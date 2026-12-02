fn main() {
    println!("cargo:rerun-if-changed=binaries");
    if let Ok(entries) = std::fs::read_dir("binaries") {
        for entry in entries.flatten() {
            println!("cargo:rerun-if-changed={}", entry.path().display());
        }
    }
    tauri_build::build();
}
