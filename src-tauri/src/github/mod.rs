//! GitHub integration through the user's `gh` CLI (`cli` runs `gh`, `model` parses responses, `change` writes).

pub mod change;
pub mod cli;
pub mod model;
