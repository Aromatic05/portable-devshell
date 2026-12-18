use crate::cli::InstanceArgs;

pub fn run(args: InstanceArgs) -> Result<String, String> {
    crate::host::lifecycle::start::run_for_instance(&args.instance)
}
