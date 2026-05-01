use cupola::crate_name;

#[test]
fn integration_smoke_imports_library() {
    assert_eq!(crate_name(), "cupola");
}
