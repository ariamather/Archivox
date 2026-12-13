const NAMESPACE: &str = "app.voxelstudio.desktop/api/";

fn credential_target(profile: &str) -> Result<String, String> {
    if !(1..=128).contains(&profile.len())
        || !profile.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
    {
        return Err(
            "凭据配置 ID 必须由 1 至 128 个小写字母、数字、连字符或下划线组成。".into(),
        );
    }
    Ok(format!("{NAMESPACE}{profile}"))
}

pub(crate) async fn get(profile: String) -> Result<Option<String>, String> {
    let target = credential_target(&profile)?;
    super::blocking(move || native::get(&target)).await
}

pub(crate) async fn set(profile: String, secret: String) -> Result<(), String> {
    let target = credential_target(&profile)?;
    super::blocking(move || native::set(&target, secret)).await
}

pub(crate) async fn delete(profile: String) -> Result<(), String> {
    let target = credential_target(&profile)?;
    super::blocking(move || native::delete(&target)).await
}

#[cfg(windows)]
mod native {
    use std::ffi::c_void;
    use std::io;
    use std::ptr::{null_mut, NonNull};
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    struct OwnedCredential(NonNull<CREDENTIALW>);

    impl Drop for OwnedCredential {
        fn drop(&mut self) {
            // CredReadW returned this allocation, including its nested fields.
            unsafe { CredFree(self.0.as_ptr().cast::<c_void>()) }
        }
    }

    pub(super) fn get(target: &str) -> Result<Option<String>, String> {
        let target = wide_target(target);
        let mut raw = null_mut();
        // The null-terminated target and output pointer are valid for this call.
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) } == 0 {
            return missing_or_error().map(|()| None);
        }
        let owned = OwnedCredential(NonNull::new(raw).ok_or("系统返回了空凭据。")?);
        // The Credential Manager owns these bytes until the credential is freed.
        let credential = unsafe { owned.0.as_ref() };
        let size = credential.CredentialBlobSize;
        if size == 0 || size > CRED_MAX_CREDENTIAL_BLOB_SIZE || credential.CredentialBlob.is_null() {
            return Err("系统中的凭据数据无效。".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(credential.CredentialBlob, size as usize) };
        let secret = std::str::from_utf8(bytes).map_err(|_| "系统中的凭据编码无效。")?;
        Ok(Some(secret.to_owned()))
    }

    pub(super) fn set(target: &str, secret: String) -> Result<(), String> {
        let mut secret = secret.into_bytes();
        if secret.is_empty() || secret.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
            return Err(format!(
                "凭据长度须在 1 至 {CRED_MAX_CREDENTIAL_BLOB_SIZE} 字节之间。"
            ));
        }
        let mut target = wide_target(target);
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // Both input buffers remain valid until CredWriteW has copied them.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err(access_error(io::Error::last_os_error()));
        }
        Ok(())
    }

    pub(super) fn delete(target: &str) -> Result<(), String> {
        let target = wide_target(target);
        // The null terminator and buffer remain valid for the call.
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
            return missing_or_error();
        }
        Ok(())
    }

    fn wide_target(target: &str) -> Vec<u16> {
        target.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn missing_or_error() -> Result<(), String> {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            return Ok(());
        }
        Err(access_error(error))
    }

    fn access_error(error: io::Error) -> String {
        format!("无法访问 Windows 凭据管理器。{error}")
    }
}

#[cfg(target_os = "macos")]
mod native {
    use security_framework::base::Error;
    use security_framework::passwords::{
        delete_generic_password, generic_password, set_generic_password, PasswordOptions,
    };
    use security_framework_sys::base::errSecItemNotFound;

    const SERVICE: &str = "app.voxelstudio.desktop";
    const MAX_BYTES: usize = 2048;

    pub(super) fn get(target: &str) -> Result<Option<String>, String> {
        let bytes = match generic_password(PasswordOptions::new_generic_password(SERVICE, target)) {
            Ok(bytes) => bytes,
            Err(error) if error.code() == errSecItemNotFound => return Ok(None),
            Err(error) => return Err(access_error(error)),
        };
        if bytes.is_empty() || bytes.len() > MAX_BYTES {
            return Err("系统中的凭据数据无效。".into());
        }
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "系统中的凭据编码无效。".into())
    }

    pub(super) fn set(target: &str, secret: String) -> Result<(), String> {
        if !(1..=MAX_BYTES).contains(&secret.len()) {
            return Err(format!("凭据长度须在 1 至 {MAX_BYTES} 字节之间。"));
        }
        set_generic_password(SERVICE, target, secret.as_bytes()).map_err(access_error)
    }

    pub(super) fn delete(target: &str) -> Result<(), String> {
        match delete_generic_password(SERVICE, target) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == errSecItemNotFound => Ok(()),
            Err(error) => Err(access_error(error)),
        }
    }

    fn access_error(error: Error) -> String {
        format!("无法访问 macOS 钥匙串（状态 {}）。", error.code())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod native {
    const UNAVAILABLE: &str = "此平台不支持原生凭据存储。";

    pub(super) fn get(_target: &str) -> Result<Option<String>, String> {
        Err(UNAVAILABLE.into())
    }

    pub(super) fn set(_target: &str, _secret: String) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }

    pub(super) fn delete(_target: &str) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }
}

