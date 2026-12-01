//! The port over the benchmark corpus, in one long-lived process: the same
//! work as `bench/legacy.ts`, printed in the same shape.
//!
//!     cargo run --release --example bench -- <corpus.jsonl> <config.json> [rounds]

use std::collections::BTreeMap;
use std::time::Instant;

use port::{Config, post, pre};
use serde_json::{Value, json};

struct Case {
    raw: Vec<u8>,
    stream: bool,
    reply: Option<Vec<Vec<u8>>>,
    class: String,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let corpus = std::fs::read_to_string(&args[1]).expect("corpus");
    let config: Config = serde_json::from_str(&std::fs::read_to_string(&args[2]).expect("config")).expect("config JSON");
    let rounds: usize = args.get(3).map_or(10, |r| r.parse().expect("rounds"));
    let cases: Vec<Case> = corpus
        .lines()
        .filter(|l| !l.is_empty())
        .map(|line| {
            let c: Value = serde_json::from_str(line).expect("corpus line");
            Case {
                raw: c["request"].as_str().expect("request").as_bytes().to_vec(),
                stream: c["stream"].as_bool().unwrap_or(false),
                reply: c["reply"].as_array().map(|chunks| chunks.iter().map(|s| s.as_str().expect("chunk").as_bytes().to_vec()).collect()),
                class: c["class"].as_str().expect("class").to_string(),
            }
        })
        .collect();

    let mut pre_ms = Vec::new();
    let mut post_ms = Vec::new();
    let mut by_class: BTreeMap<String, Vec<f64>> = BTreeMap::new();
    let mut pieces = 0usize;
    let ms = |from: Instant, to: Instant| (to - from).as_secs_f64() * 1000.0;
    // One untimed round first, as in the legacy benchmark.
    for round in 0..=rounds {
        for c in &cases {
            let t0 = Instant::now();
            let steps = pre(&c.raw, &config);
            let t1 = Instant::now();
            let mut t2 = t1;
            if let Some(reply) = &c.reply {
                let chunks: Vec<&[u8]> = reply.iter().map(Vec::as_slice).collect();
                let out = post(&chunks, c.stream).expect("post");
                t2 = Instant::now();
                pieces += out.len();
            }
            pieces += steps.len();
            if round == 0 {
                continue;
            }
            pre_ms.push(ms(t0, t1));
            if c.reply.is_some() {
                post_ms.push(ms(t1, t2));
            }
            by_class.entry(c.class.clone()).or_default().push(ms(t0, t2));
        }
    }
    println!(
        "{}",
        json!({ "impl": "port", "requests": cases.len(), "rounds": rounds, "pieces": pieces, "times": { "pre": pre_ms, "post": post_ms }, "byClass": by_class })
    );
}
