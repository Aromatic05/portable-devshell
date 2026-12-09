use crate::cli::EnrollArgs;
use crate::host::lifecycle::enroll::{self, EnrollOptions};

pub fn run(args: EnrollArgs) -> Result<String, String> {
    let device_code = args
        .device_code
        .or_else(|| std::env::var("DEVSHELL_DEVICE_CODE").ok());
    let invite_code = args
        .invite
        .or_else(|| std::env::var("DEVSHELL_INVITE_CODE").ok());
    enroll::run(EnrollOptions {
        controller: args.controller,
        device_code,
        invite_code,
        instance: args.instance,
        proxy_url: args.proxy,
        replace_running: args.replace_running,
        no_service: args.no_service,
        enroll_only: args.enroll_only,
    })
}
