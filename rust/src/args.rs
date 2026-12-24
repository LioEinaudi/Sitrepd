use anyhow::{Result, bail};
use std::collections::HashMap;

/// Each subcommand declares its own value options and switches. Preserve
/// --key=-value and the end-of-options marker used in generated handoffs.
#[derive(Debug, Default)]
pub struct Args {
    pub pos: Vec<String>,
    options: HashMap<String, Vec<String>>,
}

impl Args {
    pub(crate) fn rollover(argv: &[String]) -> Result<Self> {
        Self::parse_repeatable(
            argv,
            &[
                "request-id",
                "base-version",
                "expect-database",
                "expect-task",
                "task",
                "summary",
                "evidence",
                "goal",
                "next",
                "actor",
                "detail",
                "subtopic",
                "files",
                "workspace",
                "port",
                "data-dir",
                "session-host",
                "native-session-id",
                "turn-id",
                "subagent",
            ],
            &["no-bind", "json"],
            &[],
        )
    }

    pub fn parse(args: &[String], strings: &[&str], flags: &[&str]) -> Result<Self> {
        Self::parse_options(args, strings, flags, None)
    }

    /// Additional repeatable value options opt the command into rejecting
    /// duplicate singletons. Older commands retain last-value-wins parsing.
    pub fn parse_repeatable(
        args: &[String],
        strings: &[&str],
        flags: &[&str],
        repeated: &[&str],
    ) -> Result<Self> {
        Self::parse_options(args, strings, flags, Some(repeated))
    }

    fn parse_options(
        args: &[String],
        strings: &[&str],
        flags: &[&str],
        repeated: Option<&[&str]>,
    ) -> Result<Self> {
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
            let multiple = repeated.is_some_and(|keys| keys.contains(&name));
            let value = if strings.contains(&name) || multiple {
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
            let values = parsed.options.entry(name.to_owned()).or_default();
            if !multiple && !values.is_empty() {
                if repeated.is_some() {
                    bail!("Duplicate option '--{name}'")
                }
                values.clear();
            }
            values.push(value.to_owned());
        }
        Ok(parsed)
    }
    pub fn has(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.options.get(key)?.last().map(String::as_str)
    }
    pub fn all(&self, key: &str) -> impl Iterator<Item = &str> {
        self.options
            .get(key)
            .into_iter()
            .flatten()
            .map(String::as_str)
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

    #[test]
    fn repetition_is_opt_in() {
        let args = ["--nodes=7", "--nodes", "9"].map(String::from);
        let legacy = Args::parse(&args, &["nodes"], &[]).unwrap();
        assert_eq!(legacy.get("nodes"), Some("9"));
        let new = Args::parse_repeatable(&args, &[], &[], &["nodes"]).unwrap();
        assert_eq!(new.all("nodes").collect::<Vec<_>>(), ["7", "9"]);
        assert!(Args::parse_repeatable(&args, &["nodes"], &[], &[]).is_err());
        let flags = ["--force", "--force"].map(String::from);
        assert!(Args::parse_repeatable(&flags, &[], &["force"], &["nodes"]).is_err());
    }
}
