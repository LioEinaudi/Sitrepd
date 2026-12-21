//! Native stdin fixture compiled separately by visualize.test.mjs.
use std::{
    env, fs,
    io::{self, Write},
    process::{self, Command},
    thread::sleep,
    time::Duration,
};

fn main() {
    let exe = env::current_exe().unwrap();
    let pulse = exe.with_extension("pulse");
    if env::args().nth(1).as_deref() == Some("heartbeat") {
        let mut file = fs::File::create(pulse).unwrap();
        for _ in 0..300 {
            file.write_all(b".").unwrap();
            sleep(Duration::from_millis(50));
        }
        return;
    }

    let capture = exe.with_extension("stdin");
    fs::write(&capture, "launched").unwrap();
    assert_eq!(env::args_os().count(), 1);
    assert!(fs::read_dir(".").unwrap().next().is_none());
    for key in [
        "SITREPD_TASK",
        "SITREPD_VISUALIZER_SHA256",
        "CODEX_THREAD_ID",
        "PLANNER_TEST_CANARY",
    ] {
        assert!(env::var_os(key).is_none());
    }
    let input = io::read_to_string(io::stdin()).unwrap();
    fs::write(capture, &input).unwrap();
    let mode = input
        .split_once(r#""preference":""#)
        .and_then(|(_, rest)| rest.split('"').next())
        .unwrap_or_default();
    if matches!(mode, "timeout" | "overflow") {
        let mut child = Command::new(&exe).arg("heartbeat").spawn().unwrap();
        while !fs::metadata(&pulse).is_ok_and(|file| file.len() > 0) {
            sleep(Duration::from_millis(5));
        }
        if mode == "overflow" {
            io::stdout()
                .write_all(&vec![b'x'; 1024 * 1024 + 1])
                .unwrap();
        }
        child.wait().unwrap();
        return;
    }
    match mode {
        "diagnostics" => {
            eprintln!("HIDDEN-DIAGNOSTIC");
            process::exit(7);
        }
        "stderr" => {
            eprint!("{}", "x".repeat(65537));
            return;
        }
        _ => {}
    }
    let nodes = match mode {
        "partial" => "[1]",
        "foreign" => "[1,2,999]",
        _ => "[1,2]",
    };
    let extra = if mode == "unknown" {
        r#","script":"bad""#
    } else {
        ""
    };
    println!(
        r#"{{"schema":"sitrepd.view.v1","layout":"comparison","sections":[{{"title":"Comparison","nodes":{nodes},"summary":"Two nodes"{extra}}}]}}"#
    );
}
