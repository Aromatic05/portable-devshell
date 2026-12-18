//! Custom `str0m` crypto provider for DataChannel-only WebRTC sessions.
//!
//! `str0m`'s built-in `rust-crypto` feature pulls `str0m-rust-crypto`, which
//! enables `dimpl/rcgen`, and `dimpl 0.9`'s `rcgen` feature unconditionally
//! drags in `aws-lc-rs` / `aws-lc-sys` alongside `ring` and `RustCrypto`.
//! Providing our own provider lets us use `dimpl`'s pure `rust-crypto` DTLS
//! backend together with `rcgen` (`ring`) for self-signed DTLS certificates
//! and `ring` for STUN/fingerprint digests, removing `aws-lc-rs` completely.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use rcgen::{CertificateParams, DistinguishedName, DnType, IsCa, KeyPair, PKCS_ECDSA_P256_SHA256};
use ring::{digest, hmac};
use str0m::crypto::dtls::{
    DtlsCert, DtlsImplError, DtlsInstance, DtlsOutput, DtlsProvider, DtlsVersion, ProtocolVersion,
};
use str0m::crypto::{
    AeadAes128GcmCipher, AeadAes256GcmCipher, Aes128CmSha1_80Cipher, CryptoError, CryptoProvider,
    Sha1HmacProvider, Sha1Provider, Sha256Provider, SrtpProvider, SupportedAeadAes128Gcm,
    SupportedAeadAes256Gcm, SupportedAes128CmSha1_80,
};

pub(crate) fn default_crypto_provider() -> Arc<CryptoProvider> {
    static SRTP: DataChannelOnlySrtpProvider = DataChannelOnlySrtpProvider;
    static SHA1_HMAC: RingSha1HmacProvider = RingSha1HmacProvider;
    static SHA1: RingSha1Provider = RingSha1Provider;
    static SHA256: RingSha256Provider = RingSha256Provider;
    static DTLS: DimplRingDtlsProvider = DimplRingDtlsProvider;

    Arc::new(CryptoProvider {
        srtp_provider: &SRTP,
        sha1_hmac_provider: &SHA1_HMAC,
        sha1_provider: &SHA1,
        sha256_provider: &SHA256,
        dtls_provider: &DTLS,
    })
}

#[derive(Debug)]
struct RingSha1Provider;

impl Sha1Provider for RingSha1Provider {
    fn sha1(&self, data: &[u8]) -> [u8; 20] {
        let mut out = [0_u8; 20];
        out.copy_from_slice(digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, data).as_ref());
        out
    }
}

#[derive(Debug)]
struct RingSha256Provider;

impl Sha256Provider for RingSha256Provider {
    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        let mut out = [0_u8; 32];
        out.copy_from_slice(digest::digest(&digest::SHA256, data).as_ref());
        out
    }
}

#[derive(Debug)]
struct RingSha1HmacProvider;

impl Sha1HmacProvider for RingSha1HmacProvider {
    fn sha1_hmac(&self, key: &[u8], payloads: &[&[u8]]) -> [u8; 20] {
        let signing_key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key);
        let mut ctx = hmac::Context::with_key(&signing_key);
        for payload in payloads {
            ctx.update(payload);
        }
        let mut out = [0_u8; 20];
        out.copy_from_slice(ctx.sign().as_ref());
        out
    }
}

#[derive(Debug)]
struct DimplRingDtlsProvider;

impl DtlsProvider for DimplRingDtlsProvider {
    fn generate_certificate(&self) -> Option<DtlsCert> {
        let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).ok()?;
        let mut params = CertificateParams::new(Vec::<String>::new()).ok()?;

        let mut dn = DistinguishedName::new();
        dn.push(DnType::OrganizationName, "DTLS");
        dn.push(DnType::CommonName, "DTLS Peer");
        params.distinguished_name = dn;
        params.is_ca = IsCa::NoCa;

        let now = SystemTime::now();
        params.not_before = now
            .checked_sub(Duration::from_secs(24 * 60 * 60))
            .unwrap_or(now)
            .into();
        params.not_after = (now + Duration::from_secs(365 * 24 * 60 * 60)).into();

        let mut serial = [0_u8; 16];
        getrandom::fill(&mut serial).ok()?;
        params.serial_number = Some(serial.to_vec().into());

        let cert = params.self_signed(&key_pair).ok()?;
        Some(DtlsCert {
            certificate: cert.der().to_vec(),
            private_key: key_pair.serialize_der(),
        })
    }

    fn new_dtls(
        &self,
        cert: &DtlsCert,
        now: Instant,
        dtls_version: DtlsVersion,
        mtu: Option<usize>,
    ) -> Result<Box<dyn DtlsInstance>, CryptoError> {
        let dimpl_cert = dimpl::DtlsCertificate {
            certificate: cert.certificate.clone(),
            private_key: cert.private_key.clone(),
        };

        let mut builder = dimpl::Config::builder()
            .with_crypto_provider(dimpl::crypto::rust_crypto::default_provider())
            .use_server_cookie(false);
        if let Some(mtu) = mtu {
            builder = builder.mtu(mtu);
        }

        let config = Arc::new(
            builder
                .build()
                .map_err(|e| CryptoError::Other(format!("dimpl config creation failed: {e}")))?,
        );
        let dtls = match dtls_version {
            DtlsVersion::Dtls12 => dimpl::Dtls::new_12(config, dimpl_cert, now),
            DtlsVersion::Dtls13 => dimpl::Dtls::new_13(config, dimpl_cert, now),
            DtlsVersion::Auto => dimpl::Dtls::new_auto(config, dimpl_cert, now),
            _ => {
                return Err(CryptoError::Other(format!(
                    "unsupported DTLS version: {dtls_version}"
                )));
            }
        };

        Ok(Box::new(DimplDtlsInstance { dtls }))
    }
}

struct DimplDtlsInstance {
    dtls: dimpl::Dtls,
}

impl std::fmt::Debug for DimplDtlsInstance {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DimplDtlsInstance").finish()
    }
}

impl DtlsInstance for DimplDtlsInstance {
    fn set_active(&mut self, active: bool) {
        self.dtls.set_active(active);
    }

    fn handle_packet(&mut self, packet: &[u8]) -> Result<(), DtlsImplError> {
        self.dtls.handle_packet(packet)
    }

    fn poll_output<'a>(&mut self, buf: &'a mut [u8]) -> DtlsOutput<'a> {
        self.dtls.poll_output(buf)
    }

    fn handle_timeout(&mut self, now: Instant) -> Result<(), DtlsImplError> {
        self.dtls.handle_timeout(now)
    }

    fn send_application_data(&mut self, data: &[u8]) -> Result<usize, DtlsImplError> {
        self.dtls.send_application_data(data)
    }

    fn is_active(&self) -> bool {
        self.dtls.is_active()
    }

    fn protocol_version(&self) -> Option<ProtocolVersion> {
        self.dtls.protocol_version()
    }

    fn is_closing(&self) -> bool {
        self.dtls.is_closing()
    }

    fn is_closed(&self) -> bool {
        self.dtls.is_closed()
    }

    fn close(&mut self) -> Result<(), DtlsImplError> {
        self.dtls.close()
    }
}

// `str0m` derives SRTP contexts eagerly when DTLS emits keying material even on
// DataChannel-only sessions. We never open RTP/RTCP media tracks, so cipher
// creation succeeds without panicking and actual SRTP crypto operations return
// an error if ever invoked.
#[derive(Debug)]
struct DataChannelOnlySrtpProvider;

#[derive(Debug)]
struct UnsupportedSrtpFactory;

#[derive(Debug)]
struct UnsupportedSrtpCipher;

impl SrtpProvider for DataChannelOnlySrtpProvider {
    fn aes_128_cm_sha1_80(&self) -> &'static dyn SupportedAes128CmSha1_80 {
        &UnsupportedSrtpFactory
    }

    fn aead_aes_128_gcm(&self) -> &'static dyn SupportedAeadAes128Gcm {
        &UnsupportedSrtpFactory
    }

    fn aead_aes_256_gcm(&self) -> &'static dyn SupportedAeadAes256Gcm {
        &UnsupportedSrtpFactory
    }

    fn srtp_aes_128_ecb_round(&self, _key: &[u8], _input: &[u8], output: &mut [u8]) {
        output.fill(0);
    }

    fn srtp_aes_256_ecb_round(&self, _key: &[u8], _input: &[u8], output: &mut [u8]) {
        output.fill(0);
    }
}

impl SupportedAes128CmSha1_80 for UnsupportedSrtpFactory {
    fn create_cipher(&self, _key: [u8; 16], _encrypt: bool) -> Box<dyn Aes128CmSha1_80Cipher> {
        Box::new(UnsupportedSrtpCipher)
    }
}

impl SupportedAeadAes128Gcm for UnsupportedSrtpFactory {
    fn create_cipher(&self, _key: [u8; 16], _encrypt: bool) -> Box<dyn AeadAes128GcmCipher> {
        Box::new(UnsupportedSrtpCipher)
    }
}

impl SupportedAeadAes256Gcm for UnsupportedSrtpFactory {
    fn create_cipher(&self, _key: [u8; 32], _encrypt: bool) -> Box<dyn AeadAes256GcmCipher> {
        Box::new(UnsupportedSrtpCipher)
    }
}

impl Aes128CmSha1_80Cipher for UnsupportedSrtpCipher {
    fn encrypt(
        &mut self,
        _iv: &[u8; 16],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<(), CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }

    fn decrypt(
        &mut self,
        _iv: &[u8; 16],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<(), CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }
}

impl AeadAes128GcmCipher for UnsupportedSrtpCipher {
    fn encrypt(
        &mut self,
        _iv: &[u8; 12],
        _aad: &[u8],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<(), CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }

    fn decrypt(
        &mut self,
        _iv: &[u8; 12],
        _aads: &[&[u8]],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<usize, CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }
}

impl AeadAes256GcmCipher for UnsupportedSrtpCipher {
    fn encrypt(
        &mut self,
        _iv: &[u8; 12],
        _aad: &[u8],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<(), CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }

    fn decrypt(
        &mut self,
        _iv: &[u8; 12],
        _aads: &[&[u8]],
        _input: &[u8],
        _output: &mut [u8],
    ) -> Result<usize, CryptoError> {
        Err(CryptoError::Other("SRTP media is not enabled".into()))
    }
}
