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
    ));
    app.receive(Reply::Loaded(
        app.ticket,
        "method-latency".into(),
        "fixture".into(),
        Some(Browser::new(export::fixture(data, "method-latency"))),
    ));
    app
}

fn key(app: &mut App, k: crossterm::event::KeyCode) -> Option<Work> {
    let effect = app.update(Input::Key(k));
    draw(app, 120, 40);
    app.presented = true;
    effect
}

#[test]
fn only_confirm_a_presented_action_on_the_same_verified_service() {
    let mut a = App {
        can_manage: true,
        ..Default::default()
    };
    a.receive(Reply::Index(0, ServiceState::Unverified, vec![], None));
    for c in ['x', 'R', 's', 'o'] {
        assert!(key(&mut a, Char(c)).is_none());
    }
    assert!(matches!(a.modal, Modal::None));
    a.receive(Reply::Index(0, ServiceState::Offline, vec![], None));
    assert!(draw(&a, 80, 24).contains("[s] Start"));
    assert!(matches!(
        key(&mut a, Char('s')),
        Some(Work::Manage(_, ServiceAction::Up))
    ));
    a.receive(Reply::Managed(true));
    a.receive(Reply::Index(a.epoch, online(), vec![], None));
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
    a.receive(Reply::Index(a.epoch, online(), vec![], None));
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
        Some(Browser::new(export::fixture(METHOD, "method-latency"))),
    ));
    assert!(app.browser.is_none());
    assert_eq!(app.tree.current().unwrap().id, "child");
    app.schedule(|w| pending.push(w));
    assert!(matches!(pending.pop(), Some(Work::Load(_, _, _))));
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

#[test]
fn restricted_history_and_control_sequences_never_reach_frames() {
    let data = METHOD
        .replace("Order history takes", r"token=CANARY")
        .replace("Index items", r"中😀\u001b]52;c;x\u0007\u009b\u202e");
    let mut a = loaded(&data);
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
    a.receive(Reply::Index(0, online(), vec![changed], None));
    assert!(matches!(a.modal, Modal::None));
    assert!(a.browser.is_none());
    assert!(a.preview().is_none());
    for stage in ["Preparing", "Running", "Validating"] {
        a.modal = Modal::Running(stage);
        assert!(draw(&a, 80, 24).contains(stage));
        assert!(matches!(key(&mut a, Esc), Some(Work::Cancel)));
    }
    a.finished(Err(export::ExportError::Cancelled));
    assert!(draw(&a, 80, 24).contains("AGENT_CANCELLED"));
    a.finished(Ok(export::Artifact {
        bytes: 42,
        format: "md",
    }));
    assert!(draw(&a, 80, 24).contains("Published"));
}
