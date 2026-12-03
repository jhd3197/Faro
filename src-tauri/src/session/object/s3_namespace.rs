//! Exact-key S3 namespace operations. object_store::Path intentionally strips
//! trailing slashes, so it cannot represent folder markers for PUT/COPY/DELETE.
//! File streaming stays in object_store; signing uses its public SigV4 signer.
use crate::profiles::{AuthMethod, ConnectionProfile};
use anyhow::{bail, Context, Result};
use object_store::aws::{AwsAuthorizer, AwsCredential, AwsCredentialProvider};
use object_store::StaticCredentialProvider;
use std::sync::Arc;
use reqwest::{Client, Method, StatusCode};
use serde::Deserialize;
use std::time::Duration;
use url::Url;

pub struct S3Namespace {
    client: Client,
    bucket_url: Url,
    bucket: String,
    region: String,
    /// Saved keys, or short-lived ones from the AWS CLI's login (Plan 35),
    /// fetched per request from its cache.
    credentials: AwsCredentialProvider,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Listing {
    #[serde(default, rename = "Contents")]
    pub objects: Vec<Object>,
    #[serde(default, rename = "CommonPrefixes")]
    pub prefixes: Vec<Prefix>,
    #[serde(default)]
    next_continuation_token: Option<String>,
    #[serde(default)]
    is_truncated: bool,
    #[serde(default)]
    encoding_type: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Object {
    pub key: String,
    pub size: u64,
    pub last_modified: String,
    #[serde(rename = "ETag")]
    pub etag: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Prefix {
    pub prefix: String,
}

impl S3Namespace {
    pub fn new(profile: &ConnectionProfile) -> Result<Self> {
        let bucket = profile.bucket.clone().context("missing S3 bucket")?;
        let region = profile.region.clone().unwrap_or_else(|| "us-east-1".into());
        let endpoint = profile
            .endpoint
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let suffix = if region.starts_with("cn-") {
                    "amazonaws.com.cn"
                } else {
                    "amazonaws.com"
                };
                format!("https://s3.{region}.{suffix}")
            });
        let mut bucket_url = Url::parse(&endpoint).context("invalid S3 endpoint")?;
        bucket_url
            .path_segments_mut()
            .map_err(|_| anyhow::anyhow!("invalid S3 endpoint"))?
            .pop_if_empty()
            .push(&bucket);
        let credentials: AwsCredentialProvider = match &profile.cli_auth {
            Some(auth) => Arc::new(crate::cli_integrations::creds::AwsCli {
                auth: auth.clone(),
                data_dir: crate::cli_integrations::data_dir()?,
            }),
            None => {
                let AuthMethod::Password { password } = &profile.auth else {
                    bail!("S3 requires password authentication")
                };
                Arc::new(StaticCredentialProvider::new(AwsCredential {
                    key_id: profile.username.clone(),
                    secret_key: password.clone(),
                    token: None,
                }))
            }
        };
        Ok(Self {
            client: crate::proxy::http_client_builder(profile)?
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(60))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            bucket_url,
            bucket,
            region,
            credentials,
        })
    }

    fn object_url(&self, key: &str) -> Result<Url> {
        // Validate without using the normalized return value: the trailing slash
        // is significant. Reject dot segments rather than letting Url erase them.
        if !key.is_empty() {
            object_store::path::Path::parse(key)?;
        }
        let mut url = self.bucket_url.clone();
        if !key.is_empty() {
            url.path_segments_mut().unwrap().extend(key.split('/'));
        }
        Ok(url)
    }

    async fn request(
        &self,
        method: Method,
        url: Url,
        copy_source: Option<&str>,
    ) -> Result<reqwest::Response> {
        self.request_with(method, url, copy_source, &[]).await
    }

    async fn request_with(
        &self,
        method: Method,
        url: Url,
        copy_source: Option<&str>,
        headers: &[(String, String)],
    ) -> Result<reqwest::Response> {
        let mut builder = self.client.request(method.clone(), url);
        if method == Method::PUT {
            builder = builder.body(Vec::new());
        }
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
        if let Some(source) = copy_source {
            let encoded: String = url::form_urlencoded::byte_serialize(
                format!("/{}/{source}", self.bucket).as_bytes(),
            )
            .collect::<String>()
            .replace('+', "%20");
            builder = builder.header("x-amz-copy-source", encoded);
        }
        let mut request = builder.build()?;
        let credential = self.credentials.get_credential().await.map_err(|e| match e {
            object_store::Error::Generic { source, .. } => anyhow::anyhow!("{source}"),
            other => other.into(),
        })?;
        sign_reqwest(&mut request, |r| AwsAuthorizer::new(&credential, "s3", &self.region).try_authorize(r, None))?;
        let response = self
            .client
            .execute(request)
            .await
            .context("S3 namespace request")?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "S3 object or bucket not found",
            )
            .into());
        }
        response
            .error_for_status()
            .context("S3 namespace response")
    }

    pub async fn list(&self, prefix: &str, delimiter: bool) -> Result<Listing> {
        let mut listing = Listing::default();
        let mut token: Option<String> = None;
        loop {
            let mut url = self.bucket_url.clone();
            {
                let mut query = url.query_pairs_mut();
                query
                    .append_pair("list-type", "2")
                    .append_pair("encoding-type", "url")
                    .append_pair("prefix", prefix);
                if delimiter {
                    query.append_pair("delimiter", "/");
                }
                if let Some(t) = &token {
                    query.append_pair("continuation-token", t);
                }
            }
            let xml = self.request(Method::GET, url, None).await?.text().await?;
            let mut page: Listing = quick_xml::de::from_str(&xml).context("decode S3 listing")?;
            if page.encoding_type.as_deref() == Some("url") {
                for object in &mut page.objects {
                    object.key = decode_listed_key(&object.key)?;
                }
                for prefix in &mut page.prefixes {
                    prefix.prefix = decode_listed_key(&prefix.prefix)?;
                }
            }
            listing.objects.extend(page.objects);
            listing.prefixes.extend(page.prefixes);
            if !page.is_truncated {
                break;
            }
            let next = page
                .next_continuation_token
                .context("truncated S3 listing has no continuation token")?;
            if token.as_ref() == Some(&next) {
                bail!("S3 listing repeated a continuation token");
            }
            token = Some(next);
        }
        Ok(listing)
    }

    pub async fn exists(&self, key: &str) -> Result<bool> {
        match self
            .request(Method::HEAD, self.object_url(key)?, None)
            .await
        {
            Ok(_) => Ok(true),
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                Ok(false)
            }
            Err(e) => Err(e),
        }
    }

    pub async fn mkdir(&self, key: &str) -> Result<()> {
        self.request(Method::PUT, self.object_url(key)?, None)
            .await?;
        Ok(())
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        self.request(Method::DELETE, self.object_url(key)?, None)
            .await?;
        Ok(())
    }

    pub async fn copy(&self, from: &str, to: &str) -> Result<()> {
        let xml = self
            .request(Method::PUT, self.object_url(to)?, Some(from))
            .await?
            .text()
            .await?;
        // S3 CopyObject may return HTTP 200 with an embedded error.
        #[derive(Deserialize)]
        struct CopySuccess {
            #[serde(rename = "ETag")]
            etag: String,
        }
        let result: CopySuccess =
            quick_xml::de::from_str(&xml).context("S3 copy did not return a successful result")?;
        if result.etag.is_empty() {
            bail!("S3 copy returned an empty ETag");
        }
        Ok(())
    }
}

impl S3Namespace {
    /// An object's content type and user metadata (`x-amz-meta-*`, names
    /// without the prefix, lower-case).
    pub async fn get_metadata(&self, key: &str) -> Result<(Option<String>, Vec<(String, String)>)> {
        let resp = self.request(Method::HEAD, self.object_url(key)?, None).await?;
        let h = resp.headers();
        let content_type = h.get("content-type").and_then(|v| v.to_str().ok()).map(str::to_string);
        let meta = h
            .iter()
            .filter_map(|(k, v)| {
                let name = k.as_str().strip_prefix("x-amz-meta-")?;
                Some((name.to_string(), v.to_str().ok()?.to_string()))
            })
            .collect();
        Ok((content_type, meta))
    }

    /// Replace an object's user metadata in place: a server-side copy onto
    /// itself with `REPLACE`, keeping its content type. No bytes move.
    pub async fn set_metadata(&self, key: &str, meta: &[(String, String)]) -> Result<()> {
        let (content_type, _) = self.get_metadata(key).await?;
        let mut headers = vec![("x-amz-metadata-directive".to_string(), "REPLACE".to_string())];
        if let Some(ct) = content_type {
            headers.push(("content-type".into(), ct));
        }
        for (k, v) in meta {
            headers.push((format!("x-amz-meta-{k}"), v.clone()));
        }
        let xml = self
            .request_with(Method::PUT, self.object_url(key)?, Some(key), &headers)
            .await?
            .text()
            .await?;
        if !xml.contains("ETag") {
            bail!("S3 metadata update did not return a copy result");
        }
        Ok(())
    }
}

/// Decode a key from an `encoding-type=url` listing. S3 form-encodes it: a
/// space arrives as `+` and a literal `+` as `%2B` (botocore decodes these
/// with `unquote_plus` for the same reason).
fn decode_listed_key(raw: &str) -> Result<String> {
    Ok(percent_encoding::percent_decode_str(&raw.replace('+', " "))
        .decode_utf8()?
        .into_owned())
}

#[cfg(test)]
mod listed_key_tests {
    #[test]
    fn plus_is_a_space_and_percent_2b_is_a_plus() {
        assert_eq!(super::decode_listed_key("reports/Q1+final.pdf").unwrap(), "reports/Q1 final.pdf");
        assert_eq!(super::decode_listed_key("a%2Bb+c%20d").unwrap(), "a+b c d");
        assert_eq!(super::decode_listed_key("caf%C3%A9.txt").unwrap(), "café.txt");
    }
}

/// Run an object_store signer (it signs an `http::Request`) over a reqwest
/// request: the method, URL, headers and body are copied in, and the headers
/// the signer adds are copied back.
pub(super) fn sign_reqwest(
    request: &mut reqwest::Request,
    sign: impl FnOnce(&mut object_store::client::HttpRequest) -> object_store::Result<()>,
) -> Result<()> {
    let body = request.body().and_then(|b| b.as_bytes()).map(|b| b.to_vec()).unwrap_or_default();
    let mut http = object_store::client::HttpRequest::new(body.into());
    *http.method_mut() = request.method().clone();
    *http.uri_mut() = request.url().as_str().parse().context("request URL")?;
    *http.headers_mut() = request.headers().clone();
    sign(&mut http).context("sign the request")?;
    *request.headers_mut() = http.headers().clone();
    Ok(())
}
