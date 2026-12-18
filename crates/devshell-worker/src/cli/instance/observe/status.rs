use crate::cli::InstanceArgs;

pub fn run(args: InstanceArgs) -> Result<String, String> {
    crate::host::lifecycle::status::run_for_instance(&args.instance)
}
