//! Validate the owner and DACL through the opened handle. A new data
//! directory inherits its parent's ACL until we protect it, before any
//! secrets or database files are created.
use anyhow::{Context, Result, ensure};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
    ptr,
};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo},
        *,
    },
    Storage::FileSystem::*,
};

fn check(code: u32) -> Result<()> {
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32).into());
    }
    Ok(())
}
struct Descriptor(PSECURITY_DESCRIPTOR);
impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo transfers a single LocalAlloc block.
        unsafe {
            LocalFree(self.0);
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error(
    "Windows requires a private directory. Check inherited permissions with icacls or cold-restore sitrepd.sqlite to a new private data directory. See docs/operations.md."
)]
pub struct DirectoryAcl;

pub fn directory(path: &Path, initialize: bool) -> Result<()> {
    let file = OpenOptions::new()
        .access_mode(READ_CONTROL | FILE_READ_ATTRIBUTES | if initialize { WRITE_DAC } else { 0 })
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .context(DirectoryAcl)?;
    let meta = file.metadata()?;
    ensure!(meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0);
    verify(&file, initialize).context(DirectoryAcl)
}

// Replacement files inherit their directory's ACL, which may be broader
// than the original file's ACL. Tighten it before writing any payload.
pub fn protect_file(file: &File) -> Result<()> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    // SAFETY: reopen the same live handle for ACL operations without looking
    // up a replaceable path. The returned handle is owned independently.
    let handle = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            0,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: transfer the new valid handle to File exactly once.
    let acl = unsafe { File::from_raw_handle(handle) };
    verify(&acl, true)?;
    verify(file, false)
}

// SAFETY: the caller must supply valid SIDs with lifetimes covering the call.
unsafe fn expected_owner(owner: PSID, user: PSID, default_owner: PSID) -> bool {
    // An elevated token may create objects owned by Administrators. Only
    // accept that group when it is this token's actual default owner.
    unsafe {
        EqualSid(owner, user) != 0
            || (IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != 0
                && EqualSid(owner, default_owner) != 0)
    }
}

pub fn verify(file: &File, initialize: bool) -> Result<()> {
    let mut descriptor = Descriptor(ptr::null_mut());
    let mut owner = ptr::null_mut();
    let mut acl = ptr::null_mut();
    let handle = file.as_raw_handle();
    let mut storage = [0usize; 64];
    let mut token_owner = [0usize; 64];
    let mut size = 0;
    // SAFETY: the current process token pseudo-handle (-4) is borrowed.
    // The aligned buffers hold TOKEN_USER, TOKEN_OWNER, their SIDs and an ACL.
    // All ACE/SID pointers are borrowed from the descriptor or storage until
    // the last OS call. No pointer escapes this function.
    unsafe {
        ensure!(
            GetTokenInformation(
                (-4isize) as _,
                TokenUser,
                storage.as_mut_ptr().cast(),
                size_of_val(&storage) as u32,
                &mut size
            ) != 0
        );
        let user = (*storage.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        ensure!(
            GetTokenInformation(
                (-4isize) as _,
                TokenOwner,
                token_owner.as_mut_ptr().cast(),
                size_of_val(&token_owner) as u32,
                &mut size
            ) != 0
        );
        let default_owner = (*token_owner.as_ptr().cast::<TOKEN_OWNER>()).Owner;
        check(GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut acl,
            ptr::null_mut(),
            &mut descriptor.0,
        ))?;
        ensure!(
            !owner.is_null()
                && !default_owner.is_null()
                && expected_owner(owner, user, default_owner),
            "unexpected owner"
        );
        if initialize {
            let mut buffer = [0u32; 64];
            let dacl = buffer.as_mut_ptr().cast();
            ensure!(InitializeAcl(dacl, size_of_val(&buffer) as u32, ACL_REVISION) != 0);
            ensure!(
                AddAccessAllowedAceEx(
                    dacl,
                    ACL_REVISION,
                    CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
                    FILE_ALL_ACCESS,
                    user
                ) != 0
            );
            return check(SetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl,
                ptr::null(),
            ));
        }
        ensure!(!acl.is_null(), "missing DACL");
        for i in 0..(*acl).AceCount {
            let mut raw = ptr::null_mut();
            ensure!(GetAce(acl, i.into(), &mut raw) != 0);
            // Fail closed on unfamiliar ACE layouts. Only allow access for
            // this user and the OS principals that already control the host.
            ensure!((*raw.cast::<ACE_HEADER>()).AceType == 0, "unsupported ACE");
            let sid = ptr::addr_of_mut!((*raw.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast();
            ensure!(
                EqualSid(user, sid) != 0
                    || IsWellKnownSid(sid, WinLocalSystemSid) != 0
                    || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0,
                "non-private DACL"
            );
        }
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn only_allow_user_or_a_matching_default_administrator_owner() {
    fn sid(kind: WELL_KNOWN_SID_TYPE) -> [u32; 32] {
        let mut bytes = [0u32; 32];
        let mut len = size_of_val(&bytes) as u32;
        // SAFETY: the aligned output buffer has the indicated capacity.
        unsafe {
            assert_ne!(
                CreateWellKnownSid(kind, ptr::null_mut(), bytes.as_mut_ptr().cast(), &mut len),
                0
            );
        }
        bytes
    }
    let mut system = sid(WinLocalSystemSid);
    let mut admins = sid(WinBuiltinAdministratorsSid);
    let mut everyone = sid(WinWorldSid);
    let user = system.as_mut_ptr().cast();
    let group = admins.as_mut_ptr().cast();
    let other = everyone.as_mut_ptr().cast();
    // SAFETY: all three well-known SIDs remain valid for these comparisons.
    unsafe {
        assert!(expected_owner(user, user, group));
        assert!(expected_owner(group, user, group));
        assert!(!expected_owner(group, user, user));
        assert!(!expected_owner(other, user, other));
        assert!(!expected_owner(other, user, group));
    }
}
