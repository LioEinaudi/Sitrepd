//! Static host metadata and local hook formats. Core owns project state,
//! service access and persistence. No hosts are loaded at runtime.
mod agy;
mod driver;
mod grouped;
mod session;
pub(crate) mod visualize;
use visualize::VisualizeDriver;

use crate::args::Args;
use agy::AgyHooks;
use anyhow::Result;
pub use driver::{HookDriver, HookEdit};
use grouped::GroupedHooks;
use serde::Serialize;
pub use session::{NativeSessionContext, SessionDriver, SessionQueryOutput};

pub type SessionLocator = NativeSessionContext;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum HostId {
    Codex,
    Claude,
    Agy,
    Generic,
}

impl HostId {
    fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Agy => "agy",
            Self::Generic => "generic",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum McpScope {
    Project,
    Global,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum McpFormat {
    Json,
    Toml,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpSupport {
    Configured {
        scope: McpScope,
        config_path: &'static str,
        format: McpFormat,
    },
    ManualStdio,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HookCapability {
    pub config_path: &'static str,
    pub checkpoints: &'static [&'static str],
    pub private_git_exclude: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionIdCapability {
    pub env_vars: &'static [&'static str],
    pub explicit_flag_supported: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct NativeSessionCapability {
    pub can_locate: bool,
    pub can_read_only_query: bool,
    pub can_emit_resume_hint: bool,
    pub query_mechanism: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub instruction_file: &'static str,
    pub skill_project_dir: &'static str,
    pub skill_global_dir: &'static str,
    pub mcp: McpSupport,
    pub hooks: Option<HookCapability>,
    // None means explicit IDs only. No environment source is documented.
    pub session_id: Option<SessionIdCapability>,
    pub native_session: NativeSessionCapability,
}

pub trait HostAdapter: Sync {
    fn visualizer(&self) -> Option<&dyn VisualizeDriver> {
        None
    }
    fn id(&self) -> HostId;
    fn name(&self) -> &'static str {
        self.id().name()
    }
    fn capabilities(&self) -> Capabilities;
    fn hooks(&self) -> Option<&dyn HookDriver> {
        None
    }
    fn hook_config(&self) -> Option<(HookCapability, &dyn HookDriver)> {
        Some((self.capabilities().hooks?, self.hooks()?))
    }
    fn session(&self) -> Option<&dyn SessionDriver> {
        None
    }
    fn doctor_tips(&self, _hook_status: &str) -> Vec<&'static str> {
        Vec::new()
    }
    fn project_flag(&self) -> &'static str {
        self.name()
    }
    fn default_host(&self) -> bool {
        true
    }
    fn skill_order(&self) -> u8 {
        1
    }
    // The original grouped commands share an unqualified hook invocation.
    fn hook_host(&self) -> Option<&'static str> {
        Some(self.name())
    }
}

struct GenericAdapter;
struct CodexAdapter;
struct ClaudeAdapter;
struct AgyAdapter;

impl HostAdapter for GenericAdapter {
    fn visualizer(&self) -> Option<&dyn VisualizeDriver> {
        Some(&HostId::Generic)
    }
    fn id(&self) -> HostId {
        HostId::Generic
    }
    fn default_host(&self) -> bool {
        false
    }
    fn session(&self) -> Option<&dyn SessionDriver> {
        Some(&HostId::Generic)
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            instruction_file: "AGENTS.md",
            skill_project_dir: ".agents",
            skill_global_dir: ".agents",
            mcp: McpSupport::ManualStdio,
            hooks: None,
            session_id: self.id().session_id(),
            native_session: self.id().native_session(),
        }
    }
}

impl HostAdapter for CodexAdapter {
    fn visualizer(&self) -> Option<&dyn VisualizeDriver> {
        Some(&HostId::Codex)
    }
    fn id(&self) -> HostId {
        HostId::Codex
    }
    fn project_flag(&self) -> &'static str {
        "agents"
    }
    fn session(&self) -> Option<&dyn SessionDriver> {
        Some(&HostId::Codex)
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            mcp: McpSupport::Configured {
                scope: McpScope::Project,
                config_path: ".codex/config.toml",
                format: McpFormat::Toml,
            },
            hooks: Some(HookCapability {
                config_path: ".codex/hooks.json",
                checkpoints: grouped::CHECKPOINTS,
                private_git_exclude: None,
            }),
            session_id: self.id().session_id(),
            native_session: self.id().native_session(),
            ..GenericAdapter.capabilities()
        }
    }
    fn hooks(&self) -> Option<&dyn HookDriver> {
        Some(&GroupedHooks { async_stop: true })
    }
    fn hook_host(&self) -> Option<&'static str> {
        None
    }
}

impl HostAdapter for ClaudeAdapter {
    fn visualizer(&self) -> Option<&dyn VisualizeDriver> {
        Some(&HostId::Claude)
    }
    fn id(&self) -> HostId {
        HostId::Claude
    }
    fn skill_order(&self) -> u8 {
        0
    }
    fn session(&self) -> Option<&dyn SessionDriver> {
        Some(&HostId::Claude)
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            instruction_file: "CLAUDE.md",
            skill_project_dir: ".claude",
            skill_global_dir: ".claude",
            mcp: McpSupport::Configured {
                scope: McpScope::Project,
                config_path: ".mcp.json",
                format: McpFormat::Json,
            },
            hooks: Some(HookCapability {
                config_path: ".claude/settings.local.json",
                checkpoints: grouped::CHECKPOINTS,
                private_git_exclude: Some("/.claude/settings.local.json"),
            }),
            session_id: self.id().session_id(),
            native_session: self.id().native_session(),
        }
    }
    fn hooks(&self) -> Option<&dyn HookDriver> {
        Some(&GroupedHooks { async_stop: false })
    }
    fn hook_host(&self) -> Option<&'static str> {
        None
    }
}

impl HostAdapter for AgyAdapter {
    fn visualizer(&self) -> Option<&dyn VisualizeDriver> {
        Some(&HostId::Agy)
    }
    fn id(&self) -> HostId {
        HostId::Agy
    }
    fn skill_order(&self) -> u8 {
        2
    }
    fn session(&self) -> Option<&dyn SessionDriver> {
        Some(&HostId::Agy)
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            skill_global_dir: ".gemini/config",
            mcp: McpSupport::Configured {
                scope: McpScope::Global,
                config_path: "~/.gemini/config/mcp_config.json",
                format: McpFormat::Json,
            },
            hooks: Some(HookCapability {
                config_path: ".agents/hooks.json",
                checkpoints: &["session-start"],
                private_git_exclude: None,
            }),
            session_id: self.id().session_id(),
            native_session: self.id().native_session(),
            ..GenericAdapter.capabilities()
        }
    }
    fn hooks(&self) -> Option<&dyn HookDriver> {
        Some(&AgyHooks)
    }
    fn doctor_tips(&self, status: &str) -> Vec<&'static str> {
        if status == "missing" {
            return vec![];
        }
        vec!["Antigravity uses SessionStart only. A Stop reminder would force another model turn."]
    }
}

fn reminder_message(pointer: bool, checkpoint: &str) -> String {
    let binding = if pointer {
        "pointer present"
    } else {
        "no pointer"
    };
    format!(
        "Sitrepd enabled ({binding}). Main agent only. {checkpoint} Check the returned action. Pin --task and specify --actor on updates. Use --intent parallel for independent concurrent work. Skip questions and chat."
    )
}

/// init and enable share project selectors. install-skill has its own aliases.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Selection {
    Project,
    Skill,
}

impl Selection {
    fn flag(self, host: &dyn HostAdapter) -> &'static str {
        match self {
            Self::Project => host.project_flag(),
            Self::Skill => host.name(),
        }
    }
}

pub type Host = &'static dyn HostAdapter;

pub struct InstructionTarget {
    pub flag: &'static str,
    pub file: &'static str,
}

pub struct AdapterRegistry {
    hosts: &'static [Host],
}

impl AdapterRegistry {
    pub const fn builtin() -> Self {
        Self::new(&[&CodexAdapter, &ClaudeAdapter, &AgyAdapter, &GenericAdapter])
    }

    pub const fn new(hosts: &'static [Host]) -> Self {
        Self { hosts }
    }

    pub fn hosts(&self) -> &'static [Host] {
        self.hosts
    }

    pub fn find(&self, name: &str) -> Option<Host> {
        self.hosts.iter().copied().find(|host| host.name() == name)
    }

    pub fn parse(
        &self,
        selection: Selection,
        args: &[String],
        values: &[&str],
        switches: &[&str],
    ) -> Result<Args> {
        let mut flags = switches.to_vec();
        flags.extend(self.hosts.iter().map(|&host| selection.flag(host)));
        if selection == Selection::Skill {
            flags.push("all");
        }
        Args::parse(args, values, &flags)
    }

    pub fn select(&self, selection: Selection, opts: &Args) -> Vec<Host> {
        let explicit = self
            .hosts
            .iter()
            .any(|&host| opts.has(selection.flag(host)));
        self.hosts
            .iter()
            .copied()
            .filter(|&host| {
                if selection == Selection::Skill && opts.has("all") {
                    true
                } else if explicit {
                    opts.has(selection.flag(host))
                } else {
                    host.default_host()
                }
            })
            .collect()
    }

    // Use the first registered owner for the legacy diagnostic key and order,
    // even when another host selected that same file.
    pub fn instructions(&self, selected: &[Host]) -> Vec<InstructionTarget> {
        let mut files: Vec<InstructionTarget> = Vec::new();
        for host in self.hosts {
            let file = host.capabilities().instruction_file;
            if !files.iter().any(|target| target.file == file)
                && selected
                    .iter()
                    .any(|h| h.capabilities().instruction_file == file)
            {
                files.push(InstructionTarget {
                    flag: host.project_flag(),
                    file,
                });
            }
        }
        files
    }

    pub fn skill_dirs(&self, opts: &Args) -> Vec<&'static str> {
        let mut hosts = self.select(Selection::Skill, opts);
        hosts.sort_by_key(|host| host.skill_order());
        let mut dirs = Vec::new();
        for host in hosts {
            let caps = host.capabilities();
            let dir = if opts.has("project") {
                caps.skill_project_dir
            } else {
                caps.skill_global_dir
            };
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
        dirs
    }

    pub fn hook(&self, host: Option<&str>) -> Option<(HookCapability, &'static dyn HookDriver)> {
        self.hosts
            .iter()
            .copied()
            .find(|h| h.hook_host() == host)?
            .hook_config()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selectors_are_command_specific_and_ordered() -> Result<()> {
        let registry = AdapterRegistry::builtin();
        let select = |selection, args: &[&str]| -> Result<Vec<_>> {
            let args: Vec<_> = args.iter().map(|s| s.to_string()).collect();
            let opts = registry.parse(selection, &args, &[], &[])?;
            Ok(registry
                .select(selection, &opts)
                .iter()
                .map(|h| h.id())
                .collect())
        };
        use HostId::*;
        use Selection::*;
        assert_eq!(select(Project, &[])?, [Codex, Claude, Agy]);
        assert_eq!(select(Skill, &[])?, [Codex, Claude, Agy]);
        assert_eq!(select(Project, &["--generic"])?, [Generic]);
        assert_eq!(
            select(Project, &["--agy", "--agents", "--generic", "--agy"])?,
            [Codex, Agy, Generic]
        );
        assert_eq!(
            select(Project, &["--agents"])?,
            select(Skill, &["--codex"])?
        );
        assert!(select(Project, &["--codex"]).is_err());
        assert!(select(Project, &["--all"]).is_err());
        assert!(select(Skill, &["--agents"]).is_err());
        Ok(())
    }

    #[test]
    fn hook_resolution_keeps_legacy_invocations_and_session_seams() {
        let registry = AdapterRegistry::builtin();
        assert!(
            registry
                .hook(None)
                .unwrap()
                .1
                .reminder("resume", false)
                .is_some()
        );
        let (cap, driver) = registry.hook(Some("agy")).unwrap();
        assert_eq!(cap.checkpoints, ["session-start"]);
        assert_eq!(driver.reminder("stop", true), None);
        for host in ["generic", "unknown", "agents"] {
            assert!(registry.hook(Some(host)).is_none());
        }
        for host in registry.hosts() {
            assert_eq!(host.hooks().is_some(), host.capabilities().hooks.is_some());
            assert!(host.session().is_some());
        }
    }
}
