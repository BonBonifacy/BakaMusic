//! Reusable V2 cryptography. Protocol framing and key lifetimes belong to plugins.
use baka_core::{BakaError, Result};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::AeadInOut};
use hkdf::Hkdf;
use rquickjs::{Ctx, function::Func};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const TAG_BYTES: usize = 16;

fn error(message: &str) -> BakaError {
    BakaError::Crypto(message.into())
}

fn decode(value: &str) -> Result<Zeroizing<Vec<u8>>> {
    if value.len() > crate::limits::BYTE_OPERATION_BYTES * 2 {
        return Err(error("crypto input exceeds byte operation limit"));
    }
    // No trimming, prefixes, separators or substitution of malformed hex.
    hex::decode(value)
        .map(Zeroizing::new)
        .map_err(|_| error("invalid crypto hex input"))
}

fn fixed<const N: usize>(value: &str, message: &str) -> Result<Zeroizing<[u8; N]>> {
    if value.len() != N * 2 {
        return Err(error(message));
    }
    let mut bytes = Zeroizing::new([0u8; N]);
    hex::decode_to_slice(value, bytes.as_mut()).map_err(|_| error("invalid crypto hex input"))?;
    Ok(bytes)
}

fn public_key(private_hex: &str) -> Result<String> {
    let bytes = fixed::<32>(private_hex, "X25519 private key must be 32 bytes")?;
    let secret = StaticSecret::from(*bytes);
    Ok(hex::encode(PublicKey::from(&secret).as_bytes()))
}

fn shared_secret(private_hex: &str, public_hex: &str) -> Result<String> {
    let private = fixed::<32>(private_hex, "X25519 private key must be 32 bytes")?;
    let public = fixed::<32>(public_hex, "X25519 public key must be 32 bytes")?;
    let shared = StaticSecret::from(*private).diffie_hellman(&PublicKey::from(*public));
    if !shared.was_contributory() {
        return Err(error("X25519 noncontributory public key"));
    }
    Ok(hex::encode(shared.as_bytes()))
}

fn derive(ikm: &str, salt: &str, info: &str, length: usize) -> Result<String> {
    if !(1..=255 * 32).contains(&length) {
        return Err(error("HKDF length must be in 1..8160"));
    }
    let ikm = decode(ikm)?;
    let salt = decode(salt)?;
    let info = decode(info)?;
    let mut output = Zeroizing::new(vec![0u8; length]);
    Hkdf::<Sha256>::new(Some(&salt), &ikm)
        .expand(&info, &mut output)
        .map_err(|_| error("HKDF expansion failed"))?;
    Ok(hex::encode(&*output))
}

fn aead(key: &str, nonce: &str, data: &str, aad: &str, encrypt: bool) -> Result<String> {
    let key = fixed::<32>(key, "ChaCha20-Poly1305 key must be 32 bytes")?;
    let nonce = fixed::<12>(nonce, "ChaCha20-Poly1305 nonce must be 12 bytes")?;
    let mut data = decode(data)?;
    let aad = decode(aad)?;
    let cipher = ChaCha20Poly1305::new_from_slice(key.as_ref())
        .map_err(|_| error("invalid ChaCha20-Poly1305 key"))?;
    let nonce = Nonce::from(*nonce);
    if encrypt {
        if data.len() > crate::limits::BYTE_OPERATION_BYTES - TAG_BYTES {
            return Err(error("crypto output exceeds byte operation limit"));
        }
        cipher
            .encrypt_in_place(&nonce, &aad, &mut *data)
            .map_err(|_| error("ChaCha20-Poly1305 encryption failed"))?;
    } else {
        if data.len() < TAG_BYTES {
            return Err(error("ChaCha20-Poly1305 ciphertext requires a 16-byte tag"));
        }
        cipher
            .decrypt_in_place(&nonce, &aad, &mut *data)
            .map_err(|_| error("ChaCha20-Poly1305 authentication failed"))?;
    }
    Ok(hex::encode(&*data))
}

pub(super) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<()> {
    let baka: rquickjs::Object = ctx.globals().get("__baka")?;
    baka.set(
        "x25519_public_key",
        Func::from(|ctx: Ctx<'_>, private: String| {
            public_key(&private).map_err(|e| super::raise(&ctx, e))
        }),
    )?;
    baka.set(
        "x25519",
        Func::from(|ctx: Ctx<'_>, private: String, public: String| {
            shared_secret(&private, &public).map_err(|e| super::raise(&ctx, e))
        }),
    )?;
    baka.set(
        "hkdf_sha256",
        Func::from(
            |ctx: Ctx<'_>, ikm: String, salt: String, info: String, length: usize| {
                derive(&ikm, &salt, &info, length).map_err(|e| super::raise(&ctx, e))
            },
        ),
    )?;
    baka.set(
        "chacha20_poly1305_encrypt",
        Func::from(
            |ctx: Ctx<'_>, key: String, nonce: String, data: String, aad: String| {
                aead(&key, &nonce, &data, &aad, true).map_err(|e| super::raise(&ctx, e))
            },
        ),
    )?;
    baka.set(
        "chacha20_poly1305_decrypt",
        Func::from(
            |ctx: Ctx<'_>, key: String, nonce: String, data: String, aad: String| {
                aead(&key, &nonce, &data, &aad, false).map_err(|e| super::raise(&ctx, e))
            },
        ),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_hex_keys_and_noncontributory_peers() {
        let private = "77".repeat(32);
        for bad in ["", "00", &"gg".repeat(32), &format!(" {private}")] {
            assert!(public_key(bad).is_err());
        }
        for public in ["00".repeat(32), format!("01{}", "00".repeat(31))] {
            assert!(shared_secret(&private, &public).is_err());
        }
        assert!(derive("0", "", "", 32).is_err());
        assert!(derive("", "zz", "", 32).is_err());
        assert!(derive("", "", " ", 32).is_err());
        assert!(derive("", "", "", 0).is_err());
        assert!(derive("", "", "", 8161).is_err());
        assert_eq!(derive("", "", "", 8160).unwrap().len(), 16320);
    }

    #[test]
    fn byte_operation_limits_include_authentication_tag() {
        let key = "00".repeat(32);
        let nonce = "00".repeat(12);
        let limit = crate::limits::BYTE_OPERATION_BYTES;
        assert!(decode(&"00".repeat(limit + 1)).is_err());
        assert!(aead(&key, &nonce, &"00".repeat(limit - 15), "", true).is_err());
        assert!(aead(&key, &nonce, "", &"00".repeat(limit + 1), true).is_err());
    }
}
