//! Configurazione locale: account e impostazioni in JSON, segreti nel portachiavi di sistema.

use crate::error::Result;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const KEYRING_SERVICE: &str = "it.keynet.cobalto";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub name: String,
    pub email: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
    /// "ssl" (porta 465) oppure "starttls" (porta 587)
    pub smtp_security: String,
    #[serde(default)]
    pub signature: String,
    /// "password" oppure "oauth-microsoft" / "oauth-google"
    #[serde(default = "default_auth")]
    pub auth: String,
    /// Casella condivisa: id dell'account con cui si accede (se ne usano i token)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_of: Option<String>,
}

fn default_auth() -> String {
    "password".into()
}

impl Account {
    pub fn is_oauth(&self) -> bool {
        self.auth.starts_with("oauth-")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// "anthropic" | "openai" | "local"
    pub ai_provider: String,
    pub anthropic_model: String,
    pub openai_model: String,
    /// Permette endpoint compatibili OpenAI (Azure, Ollama, LM Studio…)
    pub openai_base_url: String,
    pub ai_language: String,
    /// AI locale con Ollama: niente crediti, i dati non escono dal Mac
    pub local_model: String,
    pub local_url: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            ai_provider: "anthropic".into(),
            anthropic_model: "claude-sonnet-5-5".into(),
            openai_model: "gpt-5".into(),
            openai_base_url: "https://api.openai.com/v1".into(),
            ai_language: "italiano".into(),
            local_model: "gemma4:26b".into(),
            local_url: "http://localhost:11434".into(),
        }
    }
}

pub struct Store {
    config_dir: PathBuf,
    cache_dir: PathBuf,
}

impl Store {
    pub fn new(config_dir: PathBuf, cache_dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&config_dir);
        let _ = std::fs::create_dir_all(&cache_dir);
        Self { config_dir, cache_dir }
    }

    fn read_json<T: for<'de> Deserialize<'de> + Default>(&self, file: &str) -> T {
        std::fs::read(self.config_dir.join(file))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn write_json<T: Serialize>(&self, file: &str, value: &T) -> Result<()> {
        let path = self.config_dir.join(file);
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(value)?)?;
        std::fs::rename(tmp, path)?;
        Ok(())
    }

    pub fn accounts(&self) -> Vec<Account> {
        self.read_json("accounts.json")
    }

    pub fn account(&self, id: &str) -> Result<Account> {
        self.accounts()
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| crate::error::AppError::msg("Account non trovato"))
    }

    pub fn save_account(&self, account: Account) -> Result<()> {
        let mut all = self.accounts();
        match all.iter_mut().find(|a| a.id == account.id) {
            Some(a) => *a = account,
            None => all.push(account),
        }
        self.write_json("accounts.json", &all)
    }

    pub fn remove_account(&self, id: &str) -> Result<()> {
        // Con un account se ne vanno anche le sue caselle condivise
        let all: Vec<Account> = self
            .accounts()
            .into_iter()
            .filter(|a| a.id != id && a.shared_of.as_deref() != Some(id))
            .collect();
        let _ = delete_secret(&format!("account:{id}"));
        crate::oauth::forget(id);
        let _ = std::fs::remove_dir_all(self.cache_dir.join(id));
        self.write_json("accounts.json", &all)
    }

    pub fn settings(&self) -> Settings {
        self.read_json("settings.json")
    }

    pub fn save_settings(&self, s: &Settings) -> Result<()> {
        self.write_json("settings.json", s)
    }

    /// Cache su disco della prima pagina di ogni cartella: l'app si apre istantaneamente.
    pub fn cache_path(&self, account_id: &str, folder: &str) -> PathBuf {
        let safe: String = folder
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        self.cache_dir.join(account_id).join(format!("{safe}.json"))
    }

    pub fn read_cache<T: for<'de> Deserialize<'de>>(&self, account_id: &str, folder: &str) -> Option<T> {
        let bytes = std::fs::read(self.cache_path(account_id, folder)).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub fn write_cache<T: Serialize>(&self, account_id: &str, folder: &str, value: &T) {
        let path = self.cache_path(account_id, folder);
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(bytes) = serde_json::to_vec(value) {
            let _ = std::fs::write(path, bytes);
        }
    }

    /// Dati locali dell'interfaccia (categorie, regole, posta programmata…): un file per nome.
    pub fn local_get(&self, name: &str) -> Result<serde_json::Value> {
        Ok(self.read_json(&local_file(name)?))
    }

    pub fn local_set(&self, name: &str, value: &serde_json::Value) -> Result<()> {
        self.write_json(&local_file(name)?, value)
    }

    // ---------- Messaggi completi scaricati in anticipo ----------

    /// Una cartella per ogni cartella IMAP; il nome in esadecimale non confonde "A B" con "A_B".
    fn bodies_dir(&self, account_id: &str, folder: &str) -> PathBuf {
        let hex: String = folder.bytes().map(|b| format!("{b:02x}")).collect();
        self.cache_dir.join(account_id).join("bodies").join(hex)
    }

    pub fn read_body(&self, account_id: &str, folder: &str, uid: u32) -> Option<Vec<u8>> {
        std::fs::read(self.bodies_dir(account_id, folder).join(format!("{uid}.eml"))).ok()
    }

    pub fn has_body(&self, account_id: &str, folder: &str, uid: u32) -> bool {
        self.bodies_dir(account_id, folder).join(format!("{uid}.eml")).exists()
    }

    /// Scrittura atomica: un'interruzione a metà non lascia mai un messaggio troncato.
    pub fn write_body(&self, account_id: &str, folder: &str, uid: u32, raw: &[u8]) {
        let dir = self.bodies_dir(account_id, folder);
        let tmp = dir.join(format!("{uid}.tmp"));
        if std::fs::write(&tmp, raw).is_ok() {
            let _ = std::fs::rename(tmp, dir.join(format!("{uid}.eml")));
        }
    }

    /// Svuota le copie se l'UIDVALIDITY è cambiato (gli UID ora indicano altri messaggi).
    pub fn check_bodies(&self, account_id: &str, folder: &str, validity: u32) {
        let dir = self.bodies_dir(account_id, folder);
        let mark = dir.join("uidvalidity");
        if std::fs::read_to_string(&mark).ok().as_deref() != Some(&validity.to_string()) {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(mark, validity.to_string());
        }
    }

    /// Tiene solo le `keep` copie più recenti (UID più alti) della cartella.
    pub fn prune_bodies(&self, account_id: &str, folder: &str, keep: usize) {
        let dir = self.bodies_dir(account_id, folder);
        let Ok(entries) = std::fs::read_dir(&dir) else { return };
        let mut uids: Vec<u32> = entries
            .filter_map(|e| e.ok()?.file_name().to_str()?.strip_suffix(".eml")?.parse().ok())
            .collect();
        if uids.len() <= keep {
            return;
        }
        uids.sort_unstable_by(|a, b| b.cmp(a));
        for uid in &uids[keep..] {
            let _ = std::fs::remove_file(dir.join(format!("{uid}.eml")));
        }
    }
}

/// Solo nomi semplici: il nome arriva dalla webview e diventa un percorso.
fn local_file(name: &str) -> Result<String> {
    let valid = name.len() <= 32
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name.chars().all(|c| c.is_ascii_lowercase() || c == '-');
    if !valid {
        return Err(crate::error::AppError::msg("Nome dati locali non valido"));
    }
    Ok(format!("local-{name}.json"))
}

pub fn set_secret(key: &str, value: &str) -> Result<()> {
    keyring::Entry::new(KEYRING_SERVICE, key)?.set_password(value)?;
    Ok(())
}

pub fn get_secret(key: &str) -> Result<String> {
    Ok(keyring::Entry::new(KEYRING_SERVICE, key)?.get_password()?)
}

pub fn has_secret(key: &str) -> bool {
    get_secret(key).map(|s| !s.is_empty()).unwrap_or(false)
}

pub fn delete_secret(key: &str) -> Result<()> {
    keyring::Entry::new(KEYRING_SERVICE, key)?.delete_credential()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Store;

    #[test]
    fn local_data_names_are_checked() {
        let root = std::env::temp_dir().join(format!("cobalto-test-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.join("cfg"), root.join("cache"));
        assert_eq!(store.local_get("tags").unwrap(), serde_json::Value::Null);
        store.local_set("tags", &serde_json::json!({"a": 1})).unwrap();
        assert_eq!(store.local_get("tags").unwrap()["a"], 1);
        for bad in ["", "../x", "Tags", "a/b", "a.json", "-x", &"a".repeat(33)] {
            assert!(store.local_set(bad, &serde_json::Value::Null).is_err(), "{bad}");
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn bodies_follow_uidvalidity_and_prune() {
        let root = std::env::temp_dir().join(format!("cobalto-test-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.join("cfg"), root.join("cache"));
        store.check_bodies("a", "INBOX", 7);
        for uid in 1..=5 {
            store.write_body("a", "INBOX", uid, format!("msg {uid}").as_bytes());
        }
        assert_eq!(store.read_body("a", "INBOX", 3).as_deref(), Some(&b"msg 3"[..]));
        store.prune_bodies("a", "INBOX", 2);
        assert!(store.has_body("a", "INBOX", 5) && store.has_body("a", "INBOX", 4) && !store.has_body("a", "INBOX", 3));
        // Stessa UIDVALIDITY: le copie restano; diversa: si svuota tutto
        store.check_bodies("a", "INBOX", 7);
        assert!(store.has_body("a", "INBOX", 5));
        store.check_bodies("a", "INBOX", 8);
        assert!(!store.has_body("a", "INBOX", 5));
        let _ = std::fs::remove_dir_all(root);
    }
}
