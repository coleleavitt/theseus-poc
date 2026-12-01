//! The deployment config (`Config` in the legacy service): per-model limits.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct Config {
    pub models: HashMap<String, Value>,
}

/// A model's limits, in tokens, as the config writes them. The legacy service
/// only checks a limit against `undefined` and then uses it as JavaScript
/// does (`Math.min`, `>`, a template literal), so any JSON value the config
/// holds is kept: a number, but also null, a string and so on.
#[derive(Debug)]
pub struct ModelConfig<'a> {
    pub max_output_tokens: Option<&'a Value>,
    pub context_window: Option<&'a Value>,
}

impl Config {
    /// The limits of `model`, if the config names it.
    pub fn model(&self, model: &str) -> Option<ModelConfig<'_>> {
        let entry = self.models.get(model)?;
        // `entry?.name` is undefined unless the entry is an object holding it.
        let limit = |name: &str| entry.as_object().and_then(|entry| entry.get(name));
        Some(ModelConfig {
            max_output_tokens: limit("max_output_tokens"),
            context_window: limit("context_window"),
        })
    }
}
