//! Saved connections: a JSON file in the app's config folder on this device.
//!
//! The frontend owns the shape of a connection; this module only needs its
//! `id` and `name`, and stamps `createdAt` / `updatedAt`. Secrets (`password`,
//! `sshSecret`) are stored only when the user opts in, and are NOT encrypted
//! yet: the file is written with owner-only permissions (0600 on Unix), and
//! `SECRET_FIELDS` marks what an encryption layer will have to cover.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Fields that hold secrets, for a later encryption layer.
#[allow(dead_code)]
pub const SECRET_FIELDS: [&str; 2] = ["password", "sshSecret"];

pub type Connection = Map<String, Value>;

#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    version: u32,
    connections: Vec<Connection>,
}

pub struct Store {
    path: PathBuf,
    lock: Mutex<()>,
}

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_id() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("c{:x}{:x}", nanos, NEXT_ID.fetch_add(1, Ordering::Relaxed))
}

fn id_of(c: &Connection) -> Option<&str> {
    c.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())
}

impl Store {
    pub fn new(path: PathBuf) -> Self {
        Self { path, lock: Mutex::new(()) }
    }

    fn read(&self) -> Result<File, String> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("could not read {}: {e}", self.path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(File { version: 1, connections: vec![] }),
            Err(e) => Err(format!("could not read {}: {e}", self.path.display())),
        }
    }

    /// Write to a temporary file next to it, then rename, so a crash never
    /// leaves a half-written file.
    fn write(&self, file: &File) -> Result<(), String> {
        let dir = self.path.parent().unwrap_or(Path::new("."));
        fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        let tmp = self.path.with_extension("json.tmp");
        let json = serde_json::to_vec_pretty(file).map_err(|e| e.to_string())?;
        {
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp).map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
            f.write_all(&json).and_then(|_| f.sync_all()).map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
        }
        fs::rename(&tmp, &self.path).map_err(|e| format!("could not save {}: {e}", self.path.display()))
    }

    pub fn list(&self) -> Result<Vec<Connection>, String> {
        let _g = self.lock.lock().unwrap();
        Ok(self.read()?.connections)
    }

    /// Insert (no or unknown `id`) or replace (known `id`); returns what was stored.
    pub fn save(&self, mut c: Connection) -> Result<Connection, String> {
        let name = c.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if name.is_empty() {
            return Err("a connection needs a name".into());
        }
        let _g = self.lock.lock().unwrap();
        let mut file = self.read()?;
        let now = now_ms();
        let existing = id_of(&c).and_then(|id| file.connections.iter().position(|x| id_of(x) == Some(id)));
        match existing {
            Some(i) => {
                let created = file.connections[i].get("createdAt").cloned().unwrap_or(Value::from(now));
                c.insert("createdAt".into(), created);
                c.insert("updatedAt".into(), Value::from(now));
                file.connections[i] = c.clone();
            }
            None => {
                if id_of(&c).is_none() {
                    c.insert("id".into(), Value::from(new_id()));
                }
                c.insert("createdAt".into(), Value::from(now));
                c.insert("updatedAt".into(), Value::from(now));
                file.connections.push(c.clone());
            }
        }
        file.version = 1;
        self.write(&file)?;
        Ok(c)
    }

    /// Merge `fields` into a stored connection without touching `updatedAt`
    /// (bookkeeping such as the last backup). Returns false if it is gone.
    pub fn merge(&self, id: &str, fields: Connection) -> Result<bool, String> {
        let _g = self.lock.lock().unwrap();
        let mut file = self.read()?;
        let Some(c) = file.connections.iter_mut().find(|x| id_of(x) == Some(id)) else {
            return Ok(false);
        };
        for (k, v) in fields {
            if k != "id" {
                c.insert(k, v);
            }
        }
        self.write(&file)?;
        Ok(true)
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        let _g = self.lock.lock().unwrap();
        let mut file = self.read()?;
        let before = file.connections.len();
        file.connections.retain(|x| id_of(x) != Some(id));
        if file.connections.len() == before {
            return Ok(false);
        }
        self.write(&file)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn obj(v: Value) -> Connection {
        v.as_object().unwrap().clone()
    }

    fn temp_store() -> (Store, PathBuf) {
        let dir = std::env::temp_dir().join(format!("pgbm-conn-test-{}-{}", std::process::id(), new_id()));
        (Store::new(dir.join("connections.json")), dir)
    }

    #[test]
    fn save_list_update_delete() {
        let (store, dir) = temp_store();
        assert!(store.list().unwrap().is_empty());
        assert!(store.save(obj(json!({"name": "  "}))).is_err());

        let a = store.save(obj(json!({"name": "Prod", "dbHost": "db.internal"}))).unwrap();
        let id = a["id"].as_str().unwrap().to_string();
        let b = store.save(obj(json!({"name": "Stage"}))).unwrap();
        assert_ne!(b["id"], a["id"]);
        assert_eq!(store.list().unwrap().len(), 2);

        let mut edited = a.clone();
        edited.insert("dbHost".into(), json!("db2.internal"));
        store.save(edited).unwrap();
        let list = store.list().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["dbHost"], "db2.internal");
        assert_eq!(list[0]["createdAt"], a["createdAt"]);

        assert!(store.merge(&id, obj(json!({"lastBackup": {"ok": true}}))).unwrap());
        assert_eq!(store.list().unwrap()[0]["lastBackup"]["ok"], true);
        assert!(!store.merge("nope", obj(json!({}))).unwrap());

        assert!(store.delete(&id).unwrap());
        assert!(!store.delete(&id).unwrap());
        assert_eq!(store.list().unwrap().len(), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join("connections.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
