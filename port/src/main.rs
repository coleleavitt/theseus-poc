//! `port pre < request.json` and `port post < response.json` print the
//! steps as JSON (`{"steps":[...]}`) on stdout.

use std::io::Read;
use std::process::ExitCode;

fn main() -> ExitCode {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let mut raw = Vec::new();
    if let Err(err) = std::io::stdin().read_to_end(&mut raw) {
        eprintln!("port: reading stdin: {err}");
        return ExitCode::FAILURE;
    }
    let steps = match mode.as_str() {
        "pre" => port::pre(&raw),
        "post" => match port::post(&raw) {
            Ok(steps) => steps,
            Err(err) => {
                eprintln!("port: the model reply is not JSON: {err}");
                return ExitCode::FAILURE;
            }
        },
        _ => {
            eprintln!("usage: port pre|post < input.json");
            return ExitCode::from(2);
        }
    };
    println!("{}", serde_json::json!({ "steps": steps }));
    ExitCode::SUCCESS
}
