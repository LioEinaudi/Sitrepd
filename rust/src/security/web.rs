//! Pair selectors are short-lived public handles. Neither a selector nor
//! a cookie alone is sufficient to claim a session.
use super::auth::{self, Keys, Scope};
use crate::protocol::AppError;
use axum::{
    Json,
    http::{HeaderMap, HeaderValue, header},
    response::IntoResponse,
    response::Response,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAIR: u64 = 120;
const SESSION: u64 = 43200;
const CAPACITY: usize = 16;
const TAB: &str = "x-sitrepd-tab";

fn invalid() -> AppError {
    AppError::new(400, "INVALID_CODE", "配对码无效或已过期。")
}
pub fn normalize(code: &str) -> Result<String, AppError> {
    let code = code.to_ascii_uppercase();
    let raw = if code.len() == 7 && code.as_bytes()[3] == b'-' {
        code.replacen('-', "", 1)
    } else {
        code
    };
    if raw.len() != 6 || !raw.bytes().all(|b| ALPHABET.contains(&b)) {
        return Err(invalid());
    }
    Ok(format!("{}-{}", &raw[..3], &raw[3..]))
}
fn generate() -> String {
    let raw: String = rand::random::<[u8; 6]>()
        .into_iter()
        .map(|b| ALPHABET[usize::from(b & 31)] as char)
        .collect();
    normalize(&raw).unwrap()
}
pub fn locked() -> AppError {
    AppError::new(401, "READ_AUTH_REQUIRED", "请在浏览器中配对。")
}
fn limit() -> AppError {
    AppError::new(429, "RATE_LIMITED", "请稍后重试。")
}
fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut values = headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|s| s.trim().split_once('='))
        .filter(|(k, _)| *k == name);
    let (_, value) = values.next()?;
    (values.next().is_none() && auth::hex(value, 64)).then(|| value.to_owned())
}
fn set(response: &mut Response, name: &str, value: &str, path: &str, age: u64) {
    let line = format!("{name}={value}; HttpOnly; SameSite=Strict; Path={path}; Max-Age={age}");
    response
        .headers_mut()
        .append(header::SET_COOKIE, HeaderValue::from_str(&line).unwrap());
}

struct Grant {
    cookie: String,
    tab: String,
    expires: Instant,
}
impl Grant {
    fn new(seconds: u64) -> Self {
        Self {
            cookie: auth::random(),
            tab: auth::random(),
            expires: Instant::now() + Duration::from_secs(seconds),
        }
    }
    fn shares_cookie(&self, cookie: &str) -> bool {
        bool::from(self.cookie.as_bytes().ct_eq(cookie.as_bytes()))
    }
    fn matches(&self, cookie: &str, tab: &[u8]) -> bool {
        self.shares_cookie(cookie) & bool::from(self.tab.as_bytes().ct_eq(tab))
    }
}
struct Pending {
    grant: Grant,
    code: String,
    approved: bool,
}
#[derive(Default)]
pub struct Sessions {
    pending: Vec<Pending>,
    active: Vec<Grant>,
    starts: Vec<Instant>,
    failures: Vec<Instant>,
}
impl Sessions {
    fn prune(&mut self) {
        let now = Instant::now();
        self.pending.retain(|p| p.grant.expires > now);
        self.active.retain(|g| g.expires > now);
        self.starts.retain(|t| t.elapsed().as_secs() < 60);
        self.failures.retain(|t| t.elapsed().as_secs() < 60);
    }
    pub fn access(&mut self, headers: &HeaderMap, port: u16, logout: bool) -> Result<(), AppError> {
        self.prune();
        let value = cookie(headers, &format!("sitrepd_ro_{port}")).ok_or_else(locked)?;
        let tab = headers.get(TAB).ok_or_else(locked)?;
        let idx = self
            .active
            .iter()
            .position(|g| g.matches(&value, tab.as_bytes()))
            .ok_or_else(locked)?;
        if logout {
            // Clearing the shared cookie signs out every tab in this profile.
            self.active.retain(|g| !g.shares_cookie(&value));
        } else {
            let session = self.active.remove(idx);
            self.active.push(session);
        }
        Ok(())
    }
    pub fn browser(&mut self, path: &str, h: &HeaderMap, port: u16) -> Result<Response, AppError> {
        self.prune();
        let pair = format!("sitrepd_pair_{port}");
        let ro = format!("sitrepd_ro_{port}");
        match path {
            "/api/web-auth/start" => {
                if h.contains_key(TAB) {
                    return Err(locked());
                }
                if self.starts.len() >= 32 {
                    return Err(limit());
                }
                self.starts.push(Instant::now());
                if let Some(old) = cookie(h, &pair) {
                    self.pending.retain(|p| p.grant.cookie != old);
                }
                if self.pending.len() >= CAPACITY {
                    return Err(limit());
                }
                let mut code = generate();
                while self.pending.iter().any(|p| p.code == code) {
                    code = generate()
                }
                let grant = Grant::new(PAIR);
                let mut response =
                    Json(json!({"code":code,"tab_proof":grant.tab,"expires_in":PAIR}))
                        .into_response();
                set(&mut response, &pair, &grant.cookie, "/api/web-auth", PAIR);
                self.pending.push(Pending {
                    code,
                    grant,
                    approved: false,
                });
                Ok(response)
            }
            "/api/web-auth/poll" => {
                let value = cookie(h, &pair).ok_or_else(locked)?;
                let tab = h.get(TAB).ok_or_else(locked)?;
                let idx = self
                    .pending
                    .iter()
                    .position(|p| p.grant.matches(&value, tab.as_bytes()))
                    .ok_or_else(locked)?;
                if !self.pending[idx].approved {
                    return Ok(Json(json!({"status":"pending"})).into_response());
                }
                self.pending.remove(idx);
                let grant = Grant::new(SESSION);
                let mut response =
                    Json(json!({"status":"approved","tab_proof":grant.tab,"expires_in":SESSION}))
                        .into_response();
                set(&mut response, &pair, "", "/api/web-auth", 0);
                set(&mut response, &ro, &grant.cookie, "/api", SESSION);
                if self.active.len() == CAPACITY {
                    self.active.remove(0);
                }
                // Browsers replace the cookie across tabs. Keep each previously
                // approved tab's proof, original expiry and LRU position.
                if let Some(old) = cookie(h, &ro) {
                    for existing in &mut self.active {
                        if existing.shares_cookie(&old) {
                            existing.cookie.clone_from(&grant.cookie);
                        }
                    }
                }
                self.active.push(grant);
                Ok(response)
            }
            "/api/web-auth/logout" => {
                self.access(h, port, true)?;
                let mut response = Json(json!({"ok":true})).into_response();
                set(&mut response, &ro, "", "/api", 0);
                Ok(response)
            }
            _ => unreachable!(),
        }
    }
    pub fn admin(
        &mut self,
        path: &str,
        body: &Value,
        headers: &HeaderMap,
        port: u16,
        keys: &Keys,
    ) -> Result<Value, AppError> {
        self.prune();
        match path {
            "/api/web-auth/pending" => {
                return Ok(
                    json!({"codes":self.pending.iter().filter(|p|!p.approved).map(|p|&p.code).collect::<Vec<_>>()}),
                );
            }
            "/api/web-auth/revoke-all" => {
                self.pending.clear();
                self.active.clear();
            }
            "/api/web-auth/approve" => {
                if self.failures.len() >= 8 {
                    return Err(limit());
                }
                self.failures.push(Instant::now());
                let code = normalize(body["code"].as_str().unwrap_or_default())?;
                let expected = auth::delegation(
                    keys.key(Scope::Read).ok_or_else(AppError::internal)?,
                    &code,
                    port,
                );
                if !headers
                    .get("x-sitrepd-read-proof")
                    .is_some_and(|v| bool::from(v.as_bytes().ct_eq(expected.as_bytes())))
                {
                    return Err(AppError::new(403, "FORBIDDEN", "需要读取授权。"));
                }
                let p = self
                    .pending
                    .iter_mut()
                    .find(|p| p.code == code && !p.approved)
                    .ok_or_else(invalid)?;
                p.approved = true;
                self.failures.pop();
            }
            _ => unreachable!(),
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(grant: &Grant, kind: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            format!("sitrepd_{kind}_1234={}", grant.cookie)
                .parse()
                .unwrap(),
        );
        h.insert(TAB, grant.tab.parse().unwrap());
        h
    }

    #[test]
    fn expired_challenges_and_sessions_fail_even_with_both_factors() {
        let mut sessions = Sessions::default();
        let grant = Grant::new(0);
        let pair = headers(&grant, "pair");
        sessions.pending.push(Pending {
            grant,
            code: generate(),
            approved: true,
        });
        sessions.active.push(Grant::new(0));
        let active = headers(&sessions.active[0], "ro");
        assert_eq!(
            sessions
                .browser("/api/web-auth/poll", &pair, 1234)
                .unwrap_err()
                .status,
            401
        );
        assert_eq!(
            sessions.access(&active, 1234, false).unwrap_err().status,
            401
        );
        assert!(sessions.pending.is_empty() && sessions.active.is_empty());
    }

    #[test]
    fn cookie_rotation_preserves_tab_grants_and_logout_revokes_only_that_profile() {
        let mut sessions = Sessions::default();
        let first = Grant::new(60);
        let other = Grant::new(SESSION);
        let old = headers(&first, "ro");
        let independent = headers(&other, "ro");
        let expires = first.expires;
        let pending = Grant::new(PAIR);
        let mut poll = headers(&pending, "pair");
        poll.insert(
            header::COOKIE,
            format!(
                "sitrepd_pair_1234={}; sitrepd_ro_1234={}",
                pending.cookie, first.cookie
            )
            .parse()
            .unwrap(),
        );
        sessions.active.extend([first, other]);
        sessions.pending.push(Pending {
            grant: pending,
            code: generate(),
            approved: true,
        });
        let _ = sessions.browser("/api/web-auth/poll", &poll, 1234).unwrap();
        assert_eq!(sessions.active[0].expires, expires);
        let second = headers(&sessions.active[2], "ro");
        assert!(second[header::COOKIE] != old[header::COOKIE]);
        assert!(second[TAB] != old[TAB] && second[TAB] != poll[TAB]);
        let mut rebound = old.clone();
        rebound.insert(header::COOKIE, second[header::COOKIE].clone());
        assert_eq!(sessions.access(&old, 1234, false).unwrap_err().status, 401);
        sessions.access(&rebound, 1234, false).unwrap();
        sessions.access(&second, 1234, false).unwrap();
        let _ = sessions
            .browser("/api/web-auth/logout", &second, 1234)
            .unwrap();
        for stale in [&rebound, &second] {
            assert_eq!(sessions.access(stale, 1234, false).unwrap_err().status, 401);
        }
        sessions.access(&independent, 1234, false).unwrap();
    }

    #[test]
    fn session_eviction_preserves_recently_used_grants() {
        let mut sessions = Sessions::default();
        sessions
            .active
            .extend((0..CAPACITY).map(|_| Grant::new(SESSION)));
        let recent = headers(&sessions.active[0], "ro");
        let idle = headers(&sessions.active[1], "ro");
        sessions.access(&recent, 1234, false).unwrap();
        let grant = Grant::new(PAIR);
        let pair = headers(&grant, "pair");
        sessions.pending.push(Pending {
            grant,
            code: generate(),
            approved: true,
        });
        let _ = sessions.browser("/api/web-auth/poll", &pair, 1234).unwrap();
        assert_eq!(sessions.active.len(), CAPACITY);
        assert_eq!(sessions.access(&idle, 1234, false).unwrap_err().status, 401);
        sessions.access(&recent, 1234, false).unwrap();
    }
}
