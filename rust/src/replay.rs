//! Both demos and external NDJSON go through a real, independent MCP process.
use crate::{
    args::Args,
    config::Endpoint,
    protocol::{MAX_BYTES, MAX_SAFE},
};
use anyhow::{Result, bail, ensure};
use rmcp::{
    Peer, RoleClient, ServiceExt, model::CallToolRequestParams, transport::TokioChildProcess,
};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufRead, BufReader},
};

pub async fn seed(ep: &Endpoint, english: bool) -> Result<()> {
    const EN: &str = include_str!("../../demo/project-en.ndjson");
    if english {
        replay(ep, EN.as_bytes(), 1, None).await
    } else {
        replay(
            ep,
            include_bytes!("../../demo/fusion.ndjson").as_slice(),
            1,
            None,
        )
        .await?;
        replay(
            ep,
            include_bytes!("../../demo/project-zh.ndjson").as_slice(),
            1,
            None,
        )
        .await
    }
}

pub async fn run(argv: &[String]) -> Result<()> {
    let args = Args::parse(argv, &["port", "data-dir", "from", "to"], &[])?;
    let positive = |s: &str| -> Result<u64> {
        let n = s.parse::<u64>().unwrap_or_default();
        ensure!(
            n > 0 && n <= MAX_SAFE && n.to_string() == s,
            "行号必须是正整数。"
        );
        Ok(n)
    };
    let from = positive(args.get("from").unwrap_or("1"))?;
    let to = args.get("to").map(positive).transpose()?;
    ensure!(
        args.pos.len() == 1 && to.is_none_or(|t| from <= t),
        "用法 sitrepd-rust replay demo/fusion.ndjson [--from 1 --to 15] [--port 4317 --data-dir 目录]"
    );
    let ep = Endpoint::resolve(args.get("port"), args.get("data-dir"), None)?;
    let file =
        File::open(&args.pos[0]).map_err(|e| anyhow::anyhow!("回放停止（已读 0 行） {e}"))?;
    replay(&ep, BufReader::new(file), from, to).await
}

async fn call(client: &Peer<RoleClient>, tool: &'static str, args: Value) -> Result<Value> {
    let Value::Object(map) = args else {
        bail!("需要事件对象。")
    };
    let req = CallToolRequestParams::new(tool).with_arguments(map);
    let res =
        tokio::time::timeout(std::time::Duration::from_secs(60), client.call_tool(req)).await??;
    let Some(value) = res.structured_content else {
        bail!("未收到工具回执")
    };
    if res.is_error == Some(true) {
        bail!("{}", value["error"])
    }
    Ok(value)
}

async fn replay(ep: &Endpoint, reader: impl BufRead, from: u64, to: Option<u64>) -> Result<()> {
    let mut cmd = tokio::process::Command::new(std::env::current_exe()?);
    cmd.arg("mcp")
        .arg("--port")
        .arg(ep.port.to_string())
        .arg("--data-dir")
        .arg(&ep.data_dir)
        .env_remove("SITREPD_AUTO_START");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let client = ().serve(TokioChildProcess::new(cmd)?).await?;
    let mut line = 0;
    let result: Result<()> = async {
        let tools = client.list_all_tools().await?;
        let names = tools.iter().map(|t| t.name.as_ref()).collect::<Vec<&str>>();
        ensure!(
            names.contains(&"report_event") && names.contains(&"get_task"),
            "找不到必需的 MCP 工具。"
        );
        println!("模拟回放 · Agent 自报 · MCP {}", names.join(", "));
        let mut last = serde_json::Map::new();
        for raw in reader.lines() {
            line += 1;
            if line < from {
                continue;
            }
            let raw = raw?;
            ensure!(
                raw.len() <= MAX_BYTES,
                "PAYLOAD_TOO_LARGE 单条简报不能超过 16 KiB。"
            );
            let event: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}').trim())
                .map_err(|_| anyhow::anyhow!("该行不是有效 JSON。"))?;
            let ack = call(&client, "report_event", event).await?;
            println!("{ack}");
            last.insert(
                ack["task_id"].as_str().unwrap().to_owned(),
                ack["seq"].clone(),
            );
            if Some(line) == to {
                break;
            }
        }
        ensure!(
            !last.is_empty() && to.is_none_or(|t| line >= t),
            "指定行超出文件范围。"
        );
        for (task_id, seq) in last {
            let seq = seq.as_u64().unwrap();
            let state = call(
                &client,
                "get_task",
                json!({"task_id":task_id,"after_seq":seq}),
            )
            .await?;
            ensure!(
                state["version"].as_u64().is_some_and(|n| n >= seq),
                "读回版本落后于已确认序号。"
            );
            println!(
                "Agent 自报 {}",
                json!({"task_id":task_id,"version":state["version"],"status":state["status"]})
            );
        }
        Ok(())
    }
    .await;
    client.cancel().await?;
    result.map_err(|e| anyhow::anyhow!("回放停止（已读 {line} 行） {e}"))
}
