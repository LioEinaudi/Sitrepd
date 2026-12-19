//! Validate the owner and DACL through the opened handle. A new data
//! directory inherits its parent's ACL until we protect it, before any
//! secrets or database files are created.
use anyhow::{Result, ensure};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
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

pub fn directory(path: &Path, initialize: bool) -> Result<()> {
    let file = OpenOptions::new()
        .access_mode(READ_CONTROL | if initialize { WRITE_DAC } else { 0 })
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    verify(&file, initialize)
}

pub fn verify(file: &File, initialize: bool) -> Result<()> {
    let mut descriptor = Descriptor(ptr::null_mut());
    let mut owner = ptr::null_mut();
    let mut acl = ptr::null_mut();
    let handle = file.as_raw_handle();
    let mut storage = [0usize; 64];
    let mut size = 0;
    // SAFETY: the current process token pseudo-handle (-4) is borrowed.
    // The aligned buffers hold TOKEN_USER with its SID and a one-entry ACL.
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
            !owner.is_null() && EqualSid(user, owner) != 0,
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
