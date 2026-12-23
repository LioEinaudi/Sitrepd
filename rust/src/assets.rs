//! Serve only embedded static files and compiled Web modules.
//! Never interpret a request path as a path on the host filesystem.

type Asset = (&'static str, &'static [u8]);

macro_rules! scripts {
    ($path:expr, $($name:literal),* $(,)?) => {
        match $path {
            $(concat!("/", $name, ".js") => Some((
                "text/javascript; charset=utf-8",
                include_bytes!(concat!("../../dist/web/", $name, ".js")),
            )),)*
            _ => None,
        }
    };
}

pub fn find(path: &str) -> Option<Asset> {
    Some(match path {
        "/" => (
            "text/html; charset=utf-8",
            include_bytes!("../../web/index.html"),
        ),
        "/style.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../web/style.css"),
        ),
        "/project.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../web/project.css"),
        ),
        "/manifest.webmanifest" => (
            "application/manifest+json; charset=utf-8",
            include_bytes!("../../web/manifest.webmanifest"),
        ),
        "/icon.svg" => (
            "image/svg+xml; charset=utf-8",
            include_bytes!("../../web/icon.svg"),
        ),
        _ => {
            return scripts!(
                path,
                "app",
                "archive",
                "board",
                "camera",
                "canvas",
                "decision-reviews",
                "decisions",
                "i18n",
                "layout",
                "minimap",
                "modules",
                "pairing",
                "preferences",
                "problems",
                "project",
                "projection",
                "registry",
                "reminders",
                "requests",
                "sidebar",
                "tiles",
                "timeline",
                "timing",
                "topic-rail",
                "tree",
                "types",
                "ui",
            );
        }
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_web_module_is_embedded_and_backend_files_are_private() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../web");
        for entry in dir.read_dir().unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "ts") {
                let name = path.file_stem().unwrap().to_str().unwrap();
                let (mime, bytes) = super::find(&format!("/{name}.js")).unwrap();
                assert!(mime.starts_with("text/javascript") && !bytes.is_empty());
            }
        }
        for private in [
            "/write.token",
            "/sitrepd.sqlite",
            "/server.js",
            "/src/config.js",
            "/../web/index.html",
        ] {
            assert!(super::find(private).is_none());
        }
    }
}
