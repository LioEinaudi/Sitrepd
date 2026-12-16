use anyhow::{Result, bail};
use std::collections::HashMap;

/// Each subcommand declares its own value options and switches. Preserve
/// --key=-value and the end-of-options marker used in generated handoffs.
#[derive(Debug, Default)]
pub struct Args {
    pub pos: Vec<String>,
    options: HashMap<String, String>,
}

impl Args {
    pub fn parse(args: &[String], strings: &[&str], flags: &[&str]) -> Result<Self> {
        let mut parsed = Self::default();
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            if arg == "--" {
                parsed.pos.extend(iter.cloned());
                break;
            }
            if !arg.starts_with('-') || arg == "-" {
                parsed.pos.push(arg.clone());
                continue;
            }
            let Some(key) = arg.strip_prefix("--") else {
                bail!("Unknown option '{arg}'")
            };
            let (name, inline) = key
                .split_once('=')
                .map_or((key, None), |(k, v)| (k, Some(v)));
            let value = if strings.contains(&name) {
                match inline {
                    Some(v) => v,
                    None => match iter.next() {
                        Some(v) if v == "-" || !v.starts_with('-') => v,
                        _ => bail!(
                            "Option '--{name}' requires an argument. Use --{name}=VALUE for leading dashes."
                        ),
                    },
                }
            } else if flags.contains(&name) && inline.is_none() {
                ""
            } else {
                bail!("Unknown option '{arg}'")
            };
            parsed.options.insert(name.to_owned(), value.to_owned());
        }
        Ok(parsed)
    }
    pub fn has(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.options.get(key).map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_dash_values() {
        let args = ["--task=-t", "--full", "--", "--foo"].map(String::from);
        let a = Args::parse(&args, &["task"], &["full"]).unwrap();
        assert_eq!(a.get("task"), Some("-t"));
        assert_eq!(a.pos, ["--foo"]);
        assert!(Args::parse(&args, &["task"], &[]).is_err());
    }
}
