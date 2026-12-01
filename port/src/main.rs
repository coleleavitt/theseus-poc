//! `port pre --config <path>` reads a request on stdin; `port post
//! [--stream]` reads the model's SSE chunks on stdin, each a 4-byte
//! big-endian length followed by that many bytes. Both print the steps as
//! JSON (`{"steps":[...]}`) on stdout.

use std::io::Read;
use std::process::ExitCode;

/// The legacy service parses and writes JSON nested up to about 40,000
/// levels deep; the port's recursion over such JSON needs a large stack.
const STACK_SIZE: usize = 256 << 20;

fn main() -> ExitCode {
    std::thread::Builder::new()
        .stack_size(STACK_SIZE)
        .spawn(run)
        .expect("spawning the pipeline thread")
        .join()
        .unwrap_or(ExitCode::FAILURE)
}

fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut raw = Vec::new();
    if let Err(err) = std::io::stdin().read_to_end(&mut raw) {
        eprintln!("port: reading stdin: {err}");
        return ExitCode::FAILURE;
    }
    let steps = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["pre", "--config", path] => match read_config(path) {
            Ok(config) => port::pre(&raw, &config),
            Err(err) => {
                eprintln!("port: reading the config {path}: {err}");
                return ExitCode::FAILURE;
            }
        },
        ["post", flags @ ..] if matches!(flags, [] | ["--stream"]) => {
            let Some(chunks) = frames(&raw) else {
                eprintln!("port: stdin is not a sequence of length-prefixed frames");
                return ExitCode::FAILURE;
            };
            match port::post(&chunks, !flags.is_empty()) {
                Ok(steps) => steps,
                Err(err) => {
                    eprintln!("port: the model's stream holds JSON the legacy service cannot parse: {err}");
                    return ExitCode::FAILURE;
                }
            }
        }
        _ => {
            eprintln!("usage: port pre --config <path> < request.json | port post [--stream] < frames");
            return ExitCode::from(2);
        }
    };
    let output = port::wire::to_string(&serde_json::json!({ "steps": steps }));
    println!("{}", port::surrogates::decode(&output));
    ExitCode::SUCCESS
}

fn read_config(path: &str) -> Result<port::Config, Box<dyn std::error::Error>> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

/// The chunks of a frame sequence, or `None` if it is cut short.
fn frames(mut raw: &[u8]) -> Option<Vec<&[u8]>> {
    let mut chunks = Vec::new();
    while !raw.is_empty() {
        let (len, rest) = raw.split_first_chunk::<4>()?;
        let (chunk, rest) = rest.split_at_checked(u32::from_be_bytes(*len) as usize)?;
        chunks.push(chunk);
        raw = rest;
    }
    Some(chunks)
}
