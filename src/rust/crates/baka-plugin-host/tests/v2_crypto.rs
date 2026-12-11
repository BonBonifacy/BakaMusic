use baka_plugin_host::PluginHost;
use serde_json::{Value, json};

async fn crypto_host(body: &str) -> PluginHost {
    let id = format!("org.example.v2-crypto-{}", std::process::id());
    let host = PluginHost::new(id.clone()).await.unwrap();
    host.load_v2_script(&format!(
        "// @baka-provider 2\nmodule.exports={{manifest:{{apiVersion:2,kind:'provider',author:'Fixture',sourceId:'fixture.v1',id:{id:?},name:'Crypto fixture',version:'1.0.0',capabilities:['media.resolve']}},handlers:{{media:{{resolve:async(r,sdk)=>{{{body}}}}}}}}}"
    ))
    .await
    .unwrap();
    host
}

async fn resolve(host: &PluginHost) -> Result<Value, String> {
    host.call_entry("media.resolve", &[json!({})])
        .await
        .map_err(|e| e.to_string())
}

#[tokio::test]
async fn crypto_sdk_matches_rfc7748_and_rfc5869_vectors_in_quickjs() {
    let host = crypto_host(
        r#"const alice='77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a';
const bob='5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb';
const alicePub=sdk.crypto.x25519PublicKey(alice);
const bobPub=sdk.crypto.x25519PublicKey(bob);
const shared=sdk.crypto.x25519(alice,bobPub);
return {alicePub,bobPub,shared,bobShared:sdk.crypto.x25519(bob,alicePub),hkdf:sdk.crypto.hkdfSha256({
  ikmHex:'0b'.repeat(22),saltHex:'000102030405060708090a0b0c',infoHex:'f0f1f2f3f4f5f6f7f8f9',length:42})};"#,
    )
    .await;
    let result = resolve(&host).await.unwrap();
    assert_eq!(
        result["alicePub"],
        "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
    );
    assert_eq!(
        result["bobPub"],
        "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"
    );
    assert_eq!(
        result["shared"],
        "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742"
    );
    assert_eq!(result["bobShared"], result["shared"]);
    assert_eq!(
        result["hkdf"],
        "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
    );
}

#[tokio::test]
async fn crypto_sdk_chacha20_poly1305_round_trips_and_authenticates_in_quickjs() {
    let host = crypto_host(
        r#"const key='808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f';
const nonce='070000004041424344454647',aad='50515253c0c1c2c3c4c5c6c7';
const data=sdk.bytes.encode('hello\u0000music\u00ff');
const frame=sdk.crypto.chacha20Poly1305Encrypt({keyHex:key,nonceHex:nonce,dataHex:data,aadHex:aad});
const opened=sdk.crypto.chacha20Poly1305Decrypt({keyHex:key,nonceHex:nonce,dataHex:frame,aadHex:aad});
return {frame,opened,data};"#,
    )
    .await;
    let result = resolve(&host).await.unwrap();
    assert_eq!(result["opened"], result["data"]);

    for body in [
        "return sdk.crypto.x25519PublicKey('00');",
        "return sdk.crypto.x25519('77'.repeat(32),'00'.repeat(32));",
        "return sdk.crypto.hkdfSha256({ikmHex:'0',length:32});",
        "return sdk.crypto.hkdfSha256({ikmHex:'',length:8161});",
        "return sdk.crypto.chacha20Poly1305Decrypt({keyHex:'00'.repeat(32),nonceHex:'00'.repeat(12),dataHex:'00'.repeat(16)});",
        "return sdk.crypto.chacha20Poly1305Encrypt({keyHex:'00'.repeat(32),nonceHex:'00'.repeat(12),dataHex:'zz'});",
    ] {
        let host = crypto_host(body).await;
        assert!(
            resolve(&host).await.is_err(),
            "accepted invalid vector: {body}"
        );
    }

    let tamper = crypto_host(
        r#"const key='00'.repeat(32),nonce='00'.repeat(12);
const encrypted=sdk.crypto.chacha20Poly1305Encrypt({keyHex:key,nonceHex:nonce,dataHex:'616263'});
const damaged=encrypted.slice(0,-2)+(encrypted.slice(-2)==='00'?'01':'00');
return sdk.crypto.chacha20Poly1305Decrypt({keyHex:key,nonceHex:nonce,dataHex:damaged});"#,
    )
    .await;
    assert!(resolve(&tamper).await.is_err());
}
