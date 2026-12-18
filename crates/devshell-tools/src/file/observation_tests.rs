use super::CommandReadPlan;
use std::path::Path;

#[test]
fn recognizes_literal_pipeline_and_rejects_dynamic_or_writing_stages() {
    let cwd = Path::new("/repo");
    for script in [
        "cat src/main.rs | grep 'fn ' | head -n 10",
        "sed -n '20,40p' src/main.rs | grep foo",
        "rg -n 'TODO' src | head -n 5",
        "head -n 20 ./a.rs",
    ] {
        assert!(CommandReadPlan::analyze(script, cwd).is_some(), "{script}");
    }
    for script in [
        "cat a.rs | tee elsewhere.rs",
        "cat a.rs; echo injected",
        "cat $FILE",
        "cat a.rs > /tmp/output",
        "cat a.rs | grep foo other.rs",
        "cat a.rs |& head",
        "python script.py",
        "cat a.rs | cut -c 1-2",
        "cat a.rs | grep -r something",
    ] {
        assert!(CommandReadPlan::analyze(script, cwd).is_none(), "{script}");
    }
}
