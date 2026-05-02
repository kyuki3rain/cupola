pub mod adapter;
pub mod application;
pub mod bootstrap;
pub mod domain;

pub const APP_NAME: &str = "cupola";

pub fn crate_name() -> &'static str {
    APP_NAME
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crate_name_matches_app_name() {
        assert_eq!(crate_name(), APP_NAME);
    }
}
