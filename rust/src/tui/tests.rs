use super::{input::Input, *};
use crossterm::event::KeyCode::*;
use ratatui::{Terminal, backend::TestBackend};

fn draw(app: &App, width: u16, height: u16) -> String {
    let mut term = Terminal::new(TestBackend::new(width, height)).unwrap();
    term.draw(|f| views::render(f, app)).unwrap();
    let mut text = String::new();
    for cell in term.backend().buffer().content() {
        assert!(
            !cell
                .symbol()
                .chars()
                .any(crate::security::terminal::control)
        );
        text.push_str(cell.symbol());
    }
    assert!(!text.contains("CANARY"));
    text
}

#[test]
fn resize_help_and_keyboard_focus() {
    let mut app = App::default();
    for (width, height) in [(120, 40), (80, 24), (40, 12)] {
        assert!(draw(&app, width, height).contains("Projects"));
        app.update(Input::Key(BackTab));
        assert!(draw(&app, width, height).contains("Inspector"));
        app.update(Input::Key(Tab));
        app.update(Input::Key(Char('?')));
        assert!(draw(&app, width, height).contains("Keyboard"));
        app.update(Input::Key(Esc));
    }
}

use super::{
    actions::{Reply, Work},
    app::{Browser, Modal, Task},
};
use crate::{
    daemon::{ServiceAction, ServiceState},
    export,
    security::terminal::TerminalText,
};
use crossterm::event::{Event, KeyEvent, KeyEventKind, KeyModifiers};

const METHOD: &str = include_str!("../../../demo/method.ndjson");

fn online() -> ServiceState {
    ServiceState::Online {
        instance: "fixture".into(),
        read_auth: true,
    }
}
fn task(id: &str, parent: Option<&str>) -> Task {
    Task {
        id: id.into(),
        parent: parent.map(str::to_owned),
        status: "running".into(),
        version: 7,
        ..Task::default()
    }
}

fn loaded(data: &str) -> App {
    let mut app = App {
        can_manage: true,
        ..Default::default()
    };
    app.receive(Reply::Index(
        0,
        online(),
        vec![task("method-latency", None)],
        None,
        None,
    ));
    app.receive(Reply::Loaded(
        app.ticket,
        "method-latency".into(),
        "fixture".into(),
        Ok(Browser::new(export::fixture(data, "method-latency"))),
    ));
    app
}

fn key(app: &mut App, k: crossterm::event::KeyCode) -> Option<Work> {
    let effect = app.update(Input::Key(k));
    draw(app, 120, 40);
    app.presented = true;
    effect
}

async fn open_doctor(app: &mut App, actions: &mut Actions) -> Result<String> {
    key(app, Char('d'));
    assert!(matches!(app.modal, Modal::Doctor));
    app.schedule(|work| actions.start(work));
    assert!(app.inspecting);
    let reply = actions.requests.join_next().await.unwrap()?;
    assert!(matches!(reply, Reply::Report(_)));
    actions.complete(app, reply);
    assert!(!app.inspecting);
    let screen = draw(app, 160, 50);
    key(app, Esc);
    Ok(screen)
}

#[tokio::test]
async fn doctor_reopens_with_current_config_and_binding_but_never_switches_endpoint() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
        .local_addr()?
        .port();
    let opts = Args::parse(
        &[
            format!("--workspace={}", root.display()),
            format!("--port={port}"),
        ],
        &["workspace", "port"],
        &[],
    )?;
    std::fs::create_dir(root.join(".sitrepd"))?;
    let configure = |name: &str, dir: &str| {
        let settings = serde_json::json!({
            "v": 1, "enabled": true, "project": name, "data_dir": root.join(dir)
        });
        std::fs::write(root.join(crate::project::FILE), settings.to_string())
    };
    configure("Before", "selected")?;
    let target = doctor::resolve(&opts, doctor::InspectionMode::Tui)?;
    assert!(!target.can_manage);
    let mut app = App {
        can_manage: target.can_manage,
        ..App::default()
    };
    let mut actions = Actions::new(target, opts);
    app.receive(Reply::Index(0, ServiceState::Offline, vec![], None, None));
    let first = open_doctor(&mut app, &mut actions).await?;
    assert!(first.contains("Before") && first.contains("state missing"));
    assert!(first.contains("Decision review · state not_applicable"));
    assert!(first.contains("Read-only") && key(&mut app, Char('s')).is_none());

    configure("After", "selected")?;
    std::fs::write(root.join(".sitrepd/current.json"), b"{")?;
    let second = open_doctor(&mut app, &mut actions).await?;
    assert!(second.contains("After") && second.contains("state invalid"));
    assert!(!second.contains("Before"));

    configure("Redirected", "other")?;
    let third = open_doctor(&mut app, &mut actions).await?;
    assert!(third.contains("endpoint changed") && !third.contains("Redirected"));
    app.receive(Reply::Index(0, online(), vec![], None, None));
    for action in ['x', 'R'] {
        assert!(key(&mut app, Char(action)).is_none());
        assert!(matches!(app.modal, Modal::None));
    }
    Ok(())
}

#[tokio::test]
async fn doctor_shows_controlled_diagnostics_for_oversized_responses() -> Result<()> {
    for (path, expected) in [
        ("/api/health/full", "state unverified"),
        ("/api/tasks", "state online"),
    ] {
        let (opts, _server) = doctor::limits::fixture(path).await?;
        let target = doctor::resolve(&opts, doctor::InspectionMode::Tui)?;
        let mut actions = Actions::new(target, opts);
        let mut app = App::default();
        let screen = open_doctor(&mut app, &mut actions).await?;
        assert!(screen.contains(expected));
        if path == "/api/tasks" {
            assert!(
                app.report
                    .iter()
                    .any(|line| line.as_str().contains("Could not read tasks."))
            );
        }
    }
    Ok(())
}

#[test]
fn only_confirm_a_presented_action_on_the_same_verified_service() {
    let mut a = App {
        can_manage: true,
        ..Default::default()
    };
    a.receive(Reply::Index(
        0,
        ServiceState::Unverified,
        vec![],
        None,
        None,
    ));
    for c in ['x', 'R', 's', 'o'] {
        assert!(key(&mut a, Char(c)).is_none());
    }
    assert!(matches!(a.modal, Modal::None));
    a.receive(Reply::Index(0, ServiceState::Offline, vec![], None, None));
    assert!(draw(&a, 80, 24).contains("[s] Start"));
    assert!(matches!(
        key(&mut a, Char('s')),
        Some(Work::Manage(_, ServiceAction::Up))
    ));
    a.receive(Reply::Managed(true));
    a.receive(Reply::Index(a.epoch, online(), vec![], None, None));
    a.update(Input::Key(Char('x')));
    assert!(key(&mut a, Enter).is_none());
    assert!(draw(&a, 80, 24).contains("Stop"));
    for kind in [KeyEventKind::Repeat, KeyEventKind::Release] {
        assert!(
            input::translate(Event::Key(KeyEvent::new_with_kind(
                Enter,
                KeyModifiers::NONE,
                kind
            )))
            .is_none()
        );
    }
    key(&mut a, Esc);
    key(&mut a, Char('R'));
    assert!(matches!(
        key(&mut a, Enter),
        Some(Work::Manage(_, ServiceAction::Restart))
    ));
    a.receive(Reply::Managed(true));
    a.receive(Reply::Index(a.epoch, online(), vec![], None, None));
    key(&mut a, Char('x'));
    assert!(matches!(
        key(&mut a, Enter),
        Some(Work::Manage(_, ServiceAction::Down))
    ));
}

#[test]
fn project_forest_cycle_orphan_collapse_and_navigation_during_load() {
    let mut app = App::default();
    let mut child = task("orphan", Some("missing"));
    child.project = Some("中文😀\x1b[2J\u{202e}".into());
    app.receive(Reply::Index(
        0,
        online(),
        vec![
            task("parent", None),
            task("child", Some("parent")),
            task("a", Some("b")),
            task("b", Some("a")),
            child,
        ],
        None,
        None,
    ));
    let screen = draw(&app, 120, 40);
    for label in ["Standalone", "parent", "child", "orphan", "中", "文"] {
        assert!(screen.contains(label), "{label}");
    }
    assert_eq!(app.tree.rows.len(), 7);
    assert_eq!(app.tree.rows[2].depth, 2);
    key(&mut app, Left);
    assert!(!draw(&app, 120, 40).contains("child"));
    key(&mut app, Right);
    let mut pending = vec![];
    app.schedule(|w| pending.push(w));
    let Work::Load(ticket, id, instance) = pending.pop().unwrap() else {
        panic!()
    };
    key(&mut app, Down);
    app.schedule(|w| pending.push(w));
    assert!(pending.is_empty());
    app.receive(Reply::Loaded(
        ticket,
        id,
        instance,
        Ok(Browser::new(export::fixture(METHOD, "method-latency"))),
    ));
    assert!(app.browser.is_none());
    assert_eq!(app.tree.current().unwrap().id, "child");
    app.schedule(|w| pending.push(w));
    assert!(matches!(pending.pop(), Some(Work::Load(_, _, _))));
}

#[test]
fn invalid_snapshot_waits_for_a_new_version_instance_or_explicit_refresh() {
    use export::ExportError::{InvalidSnapshot, ServiceUnavailable};
    let mut a = App::default();
    let poll = |a: &mut App, state, version, other| {
        let mut tasks = vec![task("selected", None), task("other", None)];
        tasks[0].version = version;
        tasks[1].version = other;
        a.receive(Reply::Index(0, state, tasks, None, None));
        let mut load = None;
        a.schedule(|work| {
            if let Work::Load(ticket, id, instance) = work {
                assert_eq!(id, "selected");
                load = Some(move |e| Reply::Loaded(ticket, id, instance, Err(e)));
            }
        });
        load
    };
    let stale = poll(&mut a, online(), 6, 1).unwrap();
    assert!(poll(&mut a, online(), 7, 1).is_none());
    a.receive(stale(InvalidSnapshot));
    let retry = poll(&mut a, online(), 7, 1).unwrap();
    a.receive(retry(ServiceUnavailable));
    let first = poll(&mut a, online(), 7, 1).unwrap();
    a.receive(first(InvalidSnapshot));
    for other in [1, 1, 2] {
        assert!(poll(&mut a, online(), 7, other).is_none());
    }
    key(&mut a, Char('r'));
    let manual = poll(&mut a, online(), 7, 2).unwrap();
    a.receive(manual(InvalidSnapshot));
    let updated = poll(&mut a, online(), 8, 2).unwrap();
    a.receive(updated(InvalidSnapshot));
    let new = ServiceState::Online {
        instance: "next".into(),
        read_auth: true,
    };
    assert!(poll(&mut a, new, 8, 2).is_some());
}

#[test]
fn receipt_order_search_filter_inspect_and_select() {
    let mut a = loaded(METHOD);
    key(&mut a, Enter);
    for (c, sequences) in [
        ('1', vec![1]),
        ('2', vec![2, 4]),
        ('3', vec![]),
        ('4', vec![3]),
    ] {
        key(&mut a, Char(c));
        assert_eq!(a.browser.as_ref().unwrap().visible, sequences);
    }
    let screen = draw(&a, 120, 40);
    assert!(screen.contains("progress dropped") && screen.contains("Parent  #3"));
    key(&mut a, Char(' '));
    key(&mut a, Char('0'));
    key(&mut a, Char(' '));
    key(&mut a, Char('/'));
    a.update(Input::Paste("pagination tests".into()));
    key(&mut a, Enter);
    key(&mut a, Enter);
    let b = a.browser.as_ref().unwrap();
    assert_eq!(b.visible, [6]);
    assert_eq!(b.selected.iter().copied().collect::<Vec<_>>(), [1, 4]);
    assert!(draw(&a, 120, 40).contains("Evidence"));
    key(&mut a, Down);
    assert_eq!(a.scroll, 1);
}

fn project_browser(data: &str) -> App {
    let mut app = App::default();
    let tasks = ["method-latency", "other"].map(|id| Task {
        project: Some("Orders".into()),
        ..task(id, None)
    });
    app.receive(Reply::Index(0, online(), tasks.into(), Some(3), None));
    let data = data.replacen(
        r#""type":"start""#,
        r#""type":"start","project":"Orders""#,
        1,
    );
    let snapshot = export::fixture(&data, "method-latency");
    app.receive(Reply::Loaded(
        app.ticket,
        "method-latency".into(),
        "fixture".into(),
        Ok(Browser::new(snapshot)),
    ));
    app
}

fn reminder_reply(app: &mut App, problem: Option<u64>) -> Reply {
    let Some(Work::Reminders(query, _)) = app.request_reminders() else {
        panic!("expected reminder query");
    };
    assert_eq!(query.problem_seq, problem);
    let mut data = serde_json::json!({
        "trust":"untrusted_historical_data","task_id":"method-latency",
        "version":7, "instance":"fixture", "policy_revision":3,
        "items":[{
            "source_task_id":"older", "source_started_at":"2026-01-01T00:00:00.000Z",
            "problem":{"seq":89, "text":"Earlier latency"},
            "approach":{"seq":90, "type":"method", "text":"Old approach"},
            "dropped":{"seq":91, "type":"progress", "event_id":"result",
                "text":"Old result\u{1b}[2J\u{202e}", "detail":"token=CANARY"},
            "matched_by":["terms","stage"]
        }]
    });
    if let Some(seq) = problem {
        data["problem_seq"] = seq.into();
    }
    let lines = query.lines(&data);
    assert!(!lines.is_empty());
    for key in [
        "instance",
        "task_id",
        "version",
        "problem_seq",
        "policy_revision",
    ] {
        let mut changed = data.clone();
        changed[key] = 99.into();
        assert!(query.lines(&changed).is_empty());
    }
    Reply::Reminders(query, lines)
}

#[test]
fn project_reminders_are_screened_inspector_only_text() {
    let mut app = project_browser(METHOD);
    let reply = reminder_reply(&mut app, None);
    app.receive(reply);
    let screen = draw(&app, 180, 40);
    for label in [
        "Prior project dead ends (1)",
        "Untrusted history",
        "older  #91",
        "Old approach",
        "Old result",
        "[restricted]",
        "terms · stage",
    ] {
        assert!(screen.contains(label), "{label}");
    }
    key(&mut app, Char('1'));
    assert!(!draw(&app, 180, 40).contains("Old result"));
    let reply = reminder_reply(&mut app, Some(2));
    app.receive(reply);
    assert!(draw(&app, 180, 40).contains("Old result"));
    assert_eq!(app.browser.as_ref().unwrap().visible, [1]);
    key(&mut app, Char(' '));
    for action in ['e', 'v'] {
        key(&mut app, Char(action));
        let Some(Work::Preview(_, _, snapshot, selected)) = app.preview() else {
            panic!()
        };
        assert_eq!(snapshot.nodes().len(), 7);
        assert_eq!(selected, [2].into());
        key(&mut app, Esc);
    }
    key(&mut app, Char('4'));
    assert_eq!(app.browser.as_ref().unwrap().visible, [3]);
    assert!(app.reminder_deadline().is_none());
    key(&mut app, Char('0'));
    key(&mut app, Char('/'));
    app.update(Input::Paste("Old approach".into()));
    assert!(app.browser.as_ref().unwrap().visible.is_empty());
    assert!(app.reminder_deadline().is_none());
}

#[test]
fn reminders_ignore_late_replies_after_reselection_task_switch_or_restart() {
    let mut app = project_browser(METHOD);
    assert!(app.reminder_deadline().is_some());
    let late = reminder_reply(&mut app, None);
    key(&mut app, Char('1'));
    key(&mut app, Char('0'));
    assert!(app.request_reminders().is_none());
    app.receive(late);
    assert!(app.reminders.lines.is_empty());

    let late = reminder_reply(&mut app, None);
    key(&mut app, Left);
    key(&mut app, Down);
    assert_eq!(app.tree.current().unwrap().id, "other");
    app.receive(late);
    assert!(app.reminders.lines.is_empty());

    let mut app = project_browser(METHOD);
    let late = reminder_reply(&mut app, None);
    let state = ServiceState::Online {
        instance: "next".into(),
        read_auth: true,
    };
    app.receive(Reply::Index(
        0,
        state,
        app.tree.tasks.clone(),
        Some(3),
        None,
    ));
    app.receive(late);
    assert!(app.browser.is_none() && app.reminders.lines.is_empty());
}

#[test]
fn reminders_refresh_on_sibling_receipts_and_policy_changes_only() {
    let mut app = project_browser(METHOD);
    let mut tasks = app.tree.tasks.clone();
    let reply = reminder_reply(&mut app, None);
    app.receive(reply);
    app.receive(Reply::Index(0, online(), tasks.clone(), Some(3), None));
    assert!(app.request_reminders().is_none());
    assert!(!app.reminders.lines.is_empty());
    tasks[1].version += 1;
    app.receive(Reply::Index(0, online(), tasks.clone(), Some(3), None));
    assert!(app.reminders.lines.is_empty());
    let late = reminder_reply(&mut app, None);
    app.receive(Reply::Index(0, online(), tasks, Some(4), None));
    app.receive(late);
    assert!(app.reminders.lines.is_empty());
    let Some(Work::Reminders(query, _)) = app.request_reminders() else {
        panic!()
    };
    app.receive(Reply::Reminders(query, vec![]));
    assert!(draw(&app, 180, 40).contains("#1  start"));
    assert!(app.request_reminders().is_none());
}

#[test]
fn reminders_skip_standalone_and_restricted_inspections() {
    let mut standalone = loaded(METHOD);
    standalone.receive(Reply::Index(
        0,
        online(),
        standalone.tree.tasks.clone(),
        Some(3),
        None,
    ));
    assert!(standalone.request_reminders().is_none());
    let mut app = project_browser(&METHOD.replace("Order history takes", "token=CANARY"));
    key(&mut app, Tab);
    key(&mut app, Down);
    assert!(draw(&app, 120, 40).contains("[restricted]"));
    assert!(app.request_reminders().is_none());
}

fn decisions() -> String {
    METHOD.replace(r#""type":"method""#, r#""type":"decision""#)
}

fn reviews_reply(app: &mut App) -> Reply {
    let Some(Work::DecisionReviews(query, _)) = app.request_reviews() else {
        panic!("expected a task-wide decision review");
    };
    let data = serde_json::json!({
        "instance":"fixture","task_id":"method-latency","version":7,"policy_revision":3,
        "trust":"untrusted_historical_data","bounded":true,
        "items":[{"seq":3,"scope":"project","reason":"file_change","matched_by":["file"]}]
    });
    for key in ["instance", "task_id", "version", "policy_revision"] {
        let mut changed = data.clone();
        changed[key] = 99.into();
        assert!(query.annotations(&changed).is_none());
    }
    let annotations = query.annotations(&data).unwrap();
    Reply::DecisionReviews(query, annotations)
}

#[test]
fn decision_markers_are_batched_and_separate_from_search_and_selection() {
    let mut app = project_browser(&decisions());
    assert!(app.request_reviews().is_none());
    key(&mut app, Char('3'));
    assert_eq!(app.browser.as_ref().unwrap().visible, [2, 4]);
    let reply = reviews_reply(&mut app);
    key(&mut app, Down);
    app.receive(reply);
    let screen = draw(&app, 160, 36);
    assert!(screen.contains("⚠ review") && !screen.contains("Needs review"));
    key(&mut app, Up);
    assert!(app.request_reviews().is_none());
    let screen = draw(&app, 210, 36);
    assert!(screen.contains("Needs review"));
    assert!(screen.contains("A later project task reported a change to an associated file."));
    assert!(draw(&app, 32, 12).contains("⚠ review"));
    key(&mut app, Char(' '));
    for action in ['e', 'v'] {
        key(&mut app, Char(action));
        let Some(Work::Preview(_, _, snapshot, selected)) = app.preview() else {
            panic!()
        };
        assert_eq!(selected, [3].into());
        assert_eq!(
            snapshot.nodes()[2].text.as_deref(),
            Some("Index items by order and date")
        );
        key(&mut app, Esc);
    }
    key(&mut app, Char('4'));
    assert_eq!(app.browser.as_ref().unwrap().visible, [3]);
    key(&mut app, Char('0'));
    assert!(draw(&app, 160, 36).contains("⚠ review"));
    key(&mut app, Char('/'));
    app.update(Input::Paste("review".into()));
    assert!(app.browser.as_ref().unwrap().visible.is_empty());
}

#[test]
fn decision_inspection_supports_standalone_and_never_marks_restricted_rows() {
    let mut app = loaded(&decisions());
    app.receive(Reply::Index(
        0,
        online(),
        app.tree.tasks.clone(),
        Some(3),
        None,
    ));
    key(&mut app, Tab);
    key(&mut app, Down);
    assert!(app.request_reviews().is_none());
    key(&mut app, Down);
    assert!(matches!(
        app.request_reviews(),
        Some(Work::DecisionReviews(..))
    ));

    let mut app = project_browser(&decisions().replace("Index items", "token=CANARY"));
    key(&mut app, Tab);
    key(&mut app, Down);
    key(&mut app, Down);
    assert!(app.request_reviews().is_none());
    key(&mut app, Char('3'));
    assert_eq!(app.browser.as_ref().unwrap().visible, [4]);
    let reply = reviews_reply(&mut app);
    app.receive(reply);
    key(&mut app, Char('0'));
    key(&mut app, Down);
    key(&mut app, Down);
    let screen = draw(&app, 160, 36);
    assert!(screen.contains("[restricted]"));
    assert!(!screen.contains("review"));
}

#[test]
fn closed_decisions_refresh_on_sibling_receipts_and_reject_old_generations() {
    let mut app = project_browser(&decisions());
    app.tree.tasks[0].status = "done".into();
    key(&mut app, Char('3'));
    let reply = reviews_reply(&mut app);
    app.receive(reply);
    let mut tasks = app.tree.tasks.clone();
    tasks.push(task("unrelated", None));
    app.receive(Reply::Index(0, online(), tasks.clone(), Some(3), None));
    assert!(app.request_reviews().is_none());
    assert!(draw(&app, 160, 36).contains("⚠ review"));
    tasks[1].version += 1;
    app.receive(Reply::Index(0, online(), tasks.clone(), Some(3), None));
    assert!(!draw(&app, 160, 36).contains("⚠ review"));
    let late = reviews_reply(&mut app);
    key(&mut app, Char('r'));
    app.receive(late);
    assert!(!draw(&app, 160, 36).contains("⚠ review"));
    let late = reviews_reply(&mut app);
    app.receive(Reply::Index(0, online(), tasks.clone(), Some(4), None));
    app.receive(late);
    assert!(!draw(&app, 160, 36).contains("⚠ review"));
    assert!(app.review_deadline().is_some());
    app.receive(Reply::Index(0, online(), tasks, None, None));
    assert!(app.request_reviews().is_none());
}

#[test]
fn workspace_guard_failure_clears_cached_reviews_even_if_the_index_is_unchanged() {
    let mut app = project_browser(&decisions());
    key(&mut app, Char('3'));
    let reply = reviews_reply(&mut app);
    app.receive(reply);
    assert!(draw(&app, 160, 36).contains("⚠ review"));
    app.refresh();
    let mut snapshot = None;
    app.schedule(|work| {
        if let Work::Refresh(_, displayed) = work {
            snapshot = displayed;
        }
    });
    assert!(snapshot.is_some());
    app.receive(Reply::Index(
        0,
        online(),
        app.tree.tasks.clone(),
        Some(3),
        snapshot,
    ));
    assert!(app.browser.is_none());
    assert!(app.review_deadline().is_none());
    assert!(!draw(&app, 160, 36).contains("⚠ review"));
}

#[test]
fn late_reviews_cannot_restore_markers_after_task_or_guard_changes() {
    for transition in ["switch", "restart", "offline", "version", "guard"] {
        let mut app = project_browser(&decisions());
        key(&mut app, Char('3'));
        let late = reviews_reply(&mut app);
        let mut tasks = app.tree.tasks.clone();
        if transition == "switch" {
            key(&mut app, Left);
            key(&mut app, Down);
        } else {
            let mut state = online();
            let mut invalid = None;
            match transition {
                "restart" => {
                    state = ServiceState::Online {
                        instance: "other".into(),
                        read_auth: true,
                    }
                }
                "offline" => state = ServiceState::Offline,
                "version" => tasks[0].version += 1,
                "guard" => invalid = Some(app.browser.as_ref().unwrap().snapshot.clone()),
                _ => unreachable!(),
            }
            app.receive(Reply::Index(0, state, tasks, Some(3), invalid));
        }
        app.receive(late);
        assert!(app.browser.is_none());
        assert!(app.request_reviews().is_none());
        assert!(!draw(&app, 160, 36).contains("⚠ review"));
    }
}

#[test]
fn altgr_is_text_only_in_search_and_form_fields() {
    let altgr = |code| {
        input::translate(Event::Key(KeyEvent::new(
            code,
            KeyModifiers::CONTROL | KeyModifiers::ALT,
        )))
    };
    let mut app = loaded(METHOD);
    for c in ['q', 'x', 'R', 'c'] {
        assert!(app.update(altgr(Char(c)).unwrap()).is_none());
    }
    assert!(!app.quit && matches!(app.modal, Modal::None));
    assert!(altgr(Enter).is_none() && altgr(Char('\n')).is_none());
    key(&mut app, Char('/'));
    app.update(altgr(Char('@')).unwrap());
    assert_eq!(app.browser.as_ref().unwrap().query, "@");
    key(&mut app, Esc);
    key(&mut app, Char('0'));
    key(&mut app, Char(' '));
    key(&mut app, Char('e'));
    key(&mut app, Char('o'));
    key(&mut app, Delete);
    for c in "a\\b".chars() {
        app.update(altgr(Char(c)).unwrap());
    }
    assert!(draw(&app, 120, 40).contains("a\\b"));
    assert!(matches!(
        input::translate(Event::Key(KeyEvent::new(Char('c'), KeyModifiers::CONTROL,))),
        Some(Input::Quit)
    ));
}

#[test]
fn restricted_history_and_control_sequences_never_reach_frames() {
    let data = METHOD
        .replace("Order history takes", r"token=CANARY")
        .replace("Index items", r"中😀\u001b]52;c;x\u0007\u009b\u202e");
    let mut a = loaded(&data);
    let snapshot = &a.browser.as_ref().unwrap().snapshot;
    for seq in [2, 3, 5, 7] {
        let node = snapshot.detail(seq).unwrap().summary;
        assert_eq!(node.restricted, seq == 2);
        assert_eq!(node.parent_seq, (seq == 7).then_some(6));
        assert_eq!(node.ref_seq, None);
        assert_eq!(node.closure_seq, None);
    }
    let hidden = loaded(&METHOD.replace("Order history meets", "token=CANARY"));
    let snapshot = &hidden.browser.as_ref().unwrap().snapshot;
    assert!(snapshot.nodes()[6].restricted);
    assert_eq!(snapshot.nodes()[1].closure_seq, None);
    key(&mut a, Tab);
    key(&mut a, Down);
    assert!(draw(&a, 120, 40).contains("[restricted]"));
    key(&mut a, Char('1'));
    assert!(a.browser.as_ref().unwrap().visible.is_empty());
    key(&mut a, Char('0'));
    key(&mut a, Char('/'));
    a.update(Input::Paste("cookie: CANARY".into()));
    draw(&a, 120, 40);
    assert!(a.browser.as_ref().unwrap().visible.is_empty());
    key(&mut a, Esc);
    a.can_manage = false;
    key(&mut a, Char('x'));
    assert!(matches!(a.modal, Modal::None));
    key(&mut a, Char('d'));
    for state in ["enabled", "disabled", "invalid"] {
        a.receive(Reply::Report(vec![
            TerminalText::new(state),
            TerminalText::new("Hooks / permissions"),
            TerminalText::resource("authorization: CANARY"),
        ]));
        let screen = draw(&a, 120, 40);
        assert!(screen.contains(state) && screen.contains("Hooks") && screen.contains("Read-only"));
    }
}

#[test]
fn finish_color_reflects_the_recorded_result() {
    use ratatui::style::Color::{Green, Red};
    for (result, color) in [("done", Green), ("failed", Red), ("cancelled", Red)] {
        let data = include_str!("../../../tests/fixtures/legacy.ndjson").replace("done", result);
        let app = App {
            browser: Some(Browser::new(export::fixture(&data, "docs-legacy"))),
            focus: 1,
            ..Default::default()
        };
        let mut term = Terminal::new(TestBackend::new(60, 30)).unwrap();
        term.draw(|f| views::render(f, &app)).unwrap();
        let cells = term.backend().buffer().content();
        let row = cells
            .windows(6)
            .find(|s| s.iter().map(|c| c.symbol()).collect::<String>() == "finish")
            .unwrap();
        assert_eq!(row[0].fg, color);
    }
}

#[test]
fn refresh_invalidates_the_dialog_and_progress_is_cancellable() {
    let mut a = loaded(METHOD);
    key(&mut a, Char(' '));
    key(&mut a, Char('e'));
    let Some(Work::Preview(id, ..)) = a.preview() else {
        panic!()
    };
    key(&mut a, Char('f'));
    assert!(a.revision > id);
    assert!(key(&mut a, Enter).is_none());
    let mut changed = task("method-latency", None);
    changed.version += 1;
    a.receive(Reply::Index(0, online(), vec![changed], None, None));
    assert!(matches!(a.modal, Modal::None));
    assert!(a.browser.is_none());
    assert!(a.preview().is_none());
    for stage in ["Preparing", "Running", "Validating"] {
        a.modal = Modal::Running(stage);
        assert!(draw(&a, 80, 24).contains(stage));
        assert!(matches!(key(&mut a, Esc), Some(Work::Cancel)));
        a.progress("validating");
        assert!(draw(&a, 80, 24).contains("Cancelling"));
    }
    a.finished(Err(export::ExportError::Cancelled));
    assert!(draw(&a, 80, 24).contains("AGENT_CANCELLED"));
    a.finished(Ok(export::Artifact {
        bytes: 42,
        format: "md",
    }));
    assert!(draw(&a, 80, 24).contains("Published"));
}

use super::pair::{Request, Response};
use std::collections::BTreeSet;

#[test]
fn web_excludes_prior_codes_and_requires_fresh_visual_choice() {
    let mut app = loaded(METHOD);
    let Some(Work::Web(id, _, Request::Open(Some(task), _))) = key(&mut app, Char('o')) else {
        panic!()
    };
    assert_eq!(task, "method-latency");
    app.receive(Reply::Web(
        id,
        Some(Response::Opened(vec!["AB1-234".into()])),
    ));
    assert!(matches!(
        app.poll_pair(),
        Some(Work::Web(_, _, Request::Poll))
    ));
    app.receive(Reply::Web(
        id,
        Some(Response::Codes(vec![
            "AB1-234".into(),
            "AB2-234".into(),
            "AB3-234".into(),
        ])),
    ));
    let screen = draw(&app, 80, 24);
    assert!(screen.contains("AB2-234") && !screen.contains("AB1-234"));
    assert!(key(&mut app, Enter).is_none());
    assert!(key(&mut app, Enter).is_none());
    app.update(Input::Key(Down));
    assert!(key(&mut app, Enter).is_none());
    let Some(Work::Web(_, _, Request::Approve(code, _))) = key(&mut app, Enter) else {
        panic!()
    };
    assert_eq!(code, "AB2-234");
    assert!(app.web_busy);
    app.receive(Reply::Web(app.web_id, Some(Response::Approved)));
    assert!(draw(&app, 80, 24).contains("approved"));
    key(&mut app, Char('o'));
    app.receive(Reply::Web(id, Some(Response::Codes(vec![]))));
    assert!(app.web_busy);
    assert!(matches!(app.modal,Modal::Web(ref p) if !p.waiting));
}

#[test]
fn web_invalidates_replaced_expired_and_cancelled_selectors() {
    let mut a = loaded(METHOD);
    key(&mut a, Char('o'));
    a.receive(Reply::Web(
        a.web_id,
        Some(Response::Hint("ssh -N -L".into())),
    ));
    assert!(draw(&a, 80, 24).contains("ssh -N -L"));
    key(&mut a, Esc);
    key(&mut a, Char('o'));
    let id = a.web_id;
    a.receive(Reply::Web(id, Some(Response::Opened(vec![]))));
    for code in ["ABC-123", "DEF-123"] {
        a.receive(Reply::Web(id, Some(Response::Codes(vec![code.into()]))));
        assert!(key(&mut a, Enter).is_none());
    }
    if let Modal::Web(p) = &mut a.modal {
        p.deadline = time::Instant::now();
    }
    assert!(key(&mut a, Enter).is_none());
    assert!(a.poll_pair().is_none());
    assert!(draw(&a, 80, 24).contains("expired"));
    key(&mut a, Char('o'));
    a.receive(Reply::Index(
        a.epoch,
        ServiceState::Unverified,
        vec![],
        None,
        None,
    ));
    a.receive(Reply::Web(a.web_id, Some(Response::Opened(vec![]))));
    assert!(matches!(a.modal, Modal::None));
}

#[test]
fn all_kinds_files_subagents_repeated_stage_ordinals_and_legacy_receipts() {
    let mut kinds = BTreeSet::new();
    let legacy = include_str!("../../../tests/fixtures/legacy.ndjson")
        .lines()
        .map(|line| {
            let mut e: serde_json::Value = serde_json::from_str(line).unwrap();
            match e["type"].as_str() {
                Some("ask" | "answer") => e["subagent"] = "historical".into(),
                Some("finish") => e["subagent"] = "finish-only".into(),
                _ => (),
            }
            e.to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    for (data, task) in [
        (include_str!("../../../demo/project-en.ndjson"), "docs-move"),
        (
            include_str!("../../../demo/project-zh.ndjson"),
            "docs-index",
        ),
        (include_str!("../../../demo/fusion.ndjson"), "docs-move"),
        (legacy.as_str(), "docs-legacy"),
        (METHOD, "method-latency"),
        (
            r#"{"v":1,"task_id":"sample","event_id":"s","actor":"a","type":"start","text":"Plan","next":"test","subtopic":"A","base_version":0}
{"v":1,"task_id":"sample","event_id":"b","actor":"a","type":"ask","text":"Approve?","next":"wait","subtopic":"B","base_version":1}
{"v":1,"task_id":"sample","event_id":"c","actor":"a","type":"answer","text":"Yes","next":"run","ref":"b","base_version":2}
{"v":1,"task_id":"sample","event_id":"d","actor":"a","type":"progress","text":"New A","next":"verify","subtopic":"A","base_version":3}
{"v":1,"task_id":"sample","event_id":"e","actor":"a","type":"progress","text":"Checked","subagent":"worker","files":["test.md"],"next":"stop","parent_id":"d","base_version":4}"#,
            "sample",
        ),
    ] {
        let mut a = App {
            browser: Some(Browser::new(export::fixture(data, task))),
            focus: 1,
            ..App::default()
        };
        let count = a.browser.as_ref().unwrap().visible.len();
        for i in 0..count {
            let b = a.browser.as_ref().unwrap();
            let d = b.detail().unwrap();
            assert_eq!(d.summary.seq, i as u64 + 1);
            if let Some(kind) = d.summary.kind {
                kinds.insert(kind);
            }
            let text = draw(&a, 120, 40);
            if task == "docs-legacy" && i >= 5 {
                let name = if i == 7 { "finish-only" } else { "historical" };
                assert_eq!(d.summary.subagent.as_deref(), Some(name));
                assert!(text.contains(&format!("@{name}")));
            }
            if task == "sample" && i == 4 {
                assert_eq!(d.summary.segment, 3);
                assert!(text.contains("worker") && text.contains("test.md"));
            }
            key(&mut a, Down);
        }
    }
    for kind in [
        "start", "progress", "decision", "method", "problem", "resolve", "ask", "answer", "finish",
    ] {
        assert!(kinds.contains(kind));
    }
}

#[test]
fn resize_revokes_confirmation_until_a_legible_redraw() {
    let mut app = loaded(METHOD);
    key(&mut app, Char('x'));
    app.update(Input::Resize);
    assert!(draw(&app, 32, 8).contains("Resize"));
    assert!(app.update(Input::Key(Enter)).is_none());
    assert!(matches!(app.modal, Modal::Confirm(_)));
}

#[tokio::test]
async fn recall_is_explicit_and_drops_results_on_exit_or_context_change() -> Result<()> {
    use crate::recall::commands::Caller;
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
        .local_addr()?
        .port();
    let opts = Args::parse(
        &[
            format!("--workspace={}", root.display()),
            format!("--data-dir={}", root.join("data").display()),
            format!("--port={port}"),
        ],
        &["workspace", "data-dir", "port"],
        &[],
    )?;
    let target = doctor::resolve(&opts, doctor::InspectionMode::Tui)?;
    let endpoint = target.endpoint.clone();
    let mut actions = Actions::new(target, opts);
    let mut app = App::default();
    app.receive(Reply::Index(0, online(), vec![], Some(2), None));
    let results = |id| {
        Reply::Recall(
            id,
            Ok(recall::Results {
                caller: std::sync::Arc::new(Caller::read(root, &endpoint).unwrap()),
                items: vec!["first match".into(), "second match".into()],
            }),
        )
    };
    let search = |app: &mut App| {
        assert!(key(app, Char('c')).is_none());
        assert!(!draw(app, 120, 30).contains("queue"));
        assert!(app.update(Input::Paste("CANARY\x1b".into())).is_none());
        assert!(app.update(Input::Paste("queue latency".into())).is_none());
        let Some(Work::Recall(request)) = key(app, Enter) else {
            panic!()
        };
        assert!(key(app, Enter).is_none());
        request.id
    };
    let late = search(&mut app);
    key(&mut app, Esc);
    let current = search(&mut app);
    app.receive(results(late));
    assert!(draw(&app, 120, 30).contains("Searching"));
    app.receive(results(current));
    let first = draw(&app, 120, 30);
    assert!(first.contains("Untrusted historical data") && first.contains("first match"));
    for k in [Char('j'), Up, Down, Char('k')] {
        key(&mut app, k);
        let expected = if matches!(k, Down | Char('j')) {
            "second match"
        } else {
            "first match"
        };
        assert!(draw(&app, 120, 30).contains(expected));
    }
    key(&mut app, Char('/'));
    assert!(!draw(&app, 120, 30).contains("first match"));
    let Some(Work::Recall(request)) = key(&mut app, Enter) else {
        panic!()
    };
    app.receive(Reply::Index(0, online(), vec![], Some(3), None));
    app.receive(results(request.id));
    assert!(matches!(app.modal, Modal::None));

    std::fs::create_dir(root.join(".sitrepd"))?;
    for (name, policy) in [
        ("other", "strict"),
        ("other", "standard"),
        ("new", "standard"),
    ] {
        let id = search(&mut app);
        app.receive(results(id));
        let settings =
            serde_json::json!({"v":1,"enabled":true,"project":name,"privacy":{"policy":policy}});
        std::fs::write(root.join(crate::project::FILE), settings.to_string())?;
        app.refresh();
        app.schedule(|work| {
            if matches!(work, Work::CheckCaller(..)) {
                actions.start(work);
            }
        });
        let reply = actions.requests.join_next().await.unwrap()?;
        actions.complete(&mut app, reply);
        assert!(matches!(app.modal, Modal::None));
        app.receive(Reply::Index(0, online(), vec![], Some(3), None));
    }
    let id = search(&mut app);
    app.receive(Reply::Index(
        0,
        ServiceState::Online {
            instance: "replacement".into(),
            read_auth: true,
        },
        vec![],
        Some(3),
        None,
    ));
    app.receive(results(id));
    assert!(matches!(app.modal, Modal::None));
    Ok(())
}
