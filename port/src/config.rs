//! The deployment config (`Config` in the legacy service): per-model limits.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct Config {
    pub models: HashMap<String, Value>,
}

/// A model's limits, in tokens.
#[derive(Debug)]
pub struct ModelConfig {
    pub max_output_tokens: Option<f64>,
    pub context_window: Option<f64>,
}

impl Config {
    /// The limits of `model`, if the config names it.
    pub fn model(&self, model: &str) -> Option<ModelConfig> {
        let entry = self.models.get(model)?;
        let limit = |name: &str| entry.get(name).and_then(Value::as_u64).map(|n| n as f64);
        Some(ModelConfig {
            max_output_tokens: limit("max_output_tokens"),
            context_window: limit("context_window"),
        })
    }
}
