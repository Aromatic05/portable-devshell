pub(crate) mod capture;
mod keys;
pub(crate) mod model;
mod output;
pub(crate) mod run;
mod scope;
pub mod task;
pub mod terminal;

pub(crate) use scope::confirmed_spawn_error;
