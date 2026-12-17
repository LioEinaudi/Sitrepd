use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn hash_source(hash: &mut Sha256, path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
    if path.is_dir() {
        let mut paths = fs::read_dir(path)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        paths.sort();
        for child in paths {
            hash_source(hash, &child);
        }
    } else {
        let data = fs::read(path)
            .unwrap_or_else(|e| panic!("{}: {e}. Run npm run build:web first.", path.display()));
        hash.update(path.to_string_lossy().replace('\\', "/"));
        hash.update((data.len() as u64).to_le_bytes());
        hash.update(data);
    }
}

fn main() {
    assert!(
        Path::new("../dist/web/app.js").exists(),
        "Build shared web assets with npm run build:web first"
    );
    let mut hash = Sha256::new();
    hash.update("sitrepd");
    for file in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "src",
        "../dist/web",
        "../web",
        "../demo",
        "../skills/agent-report/SKILL.md",
    ] {
        hash_source(&mut hash, Path::new(file));
    }
    println!(
        "cargo:rustc-env=SITREPD_BUILD={:.12}",
        format!("{:x}", hash.finalize())
    );
}
