//! Ricerca indicizzata di Microsoft 365: Graph trova i messaggi in un attimo,
//! poi IMAP li riconosce per Message-ID (al resto dell'app servono gli UID IMAP).

use crate::error::{AppError, Result};
use crate::store::Account;
use chrono::NaiveDate;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

const GRAPH: &str = "https://graph.microsoft.com/v1.0";

pub struct Hit {
    /// Senza parentesi angolari, come lo restituisce mail-parser
    pub message_id: String,
    pub day: NaiveDate,
}

/// Id Graph delle cartelle, per non risolverle a ogni ricerca
static FOLDERS: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

async fn get(url: &str, token: &str) -> Result<Value> {
    let resp = reqwest::Client::new().get(url).bearer_auth(token).send().await?;
    if !resp.status().is_success() {
        let v: Value = resp.json().await.unwrap_or_default();
        return Err(AppError::msg(v["error"]["message"].as_str().unwrap_or("ricerca Microsoft non disponibile").to_string()));
    }
    Ok(resp.json().await?)
}

/// Dal percorso IMAP ("INBOX/Clienti", "Posta inviata") all'id della cartella su Graph.
async fn folder_id(base: &str, token: &str, account_id: &str, path: &str) -> Result<String> {
    let key = format!("{account_id}|{path}");
    if let Some(id) = FOLDERS.lock().ok().and_then(|m| m.get(&key).cloned()) {
        return Ok(id);
    }
    let mut current: Option<String> = None;
    for (i, raw) in path.split('/').enumerate() {
        if i == 0 && raw.eq_ignore_ascii_case("INBOX") {
            current = Some("inbox".into());
            continue;
        }
        let name = crate::imap::decode_mutf7(raw).replace('\'', "''");
        let list = match &current {
            None => format!("{base}/mailFolders"),
            Some(id) => format!("{base}/mailFolders/{id}/childFolders"),
        };
        let url = reqwest::Url::parse_with_params(
            &list,
            &[("$filter", format!("displayName eq '{name}'")), ("$select", "id".into()), ("includeHiddenFolders", "true".into())],
        )
        .map_err(|e| AppError::msg(e.to_string()))?;
        let v = get(url.as_str(), token).await?;
        let id = v["value"][0]["id"]
            .as_str()
            .ok_or_else(|| AppError::msg(format!("Cartella non trovata su Microsoft 365: {path}")))?;
        current = Some(id.to_string());
    }
    let id = current.ok_or_else(|| AppError::msg("Cartella vuota"))?;
    if let Ok(mut m) = FOLDERS.lock() {
        m.insert(key, id.clone());
    }
    Ok(id)
}

pub async fn search(acc: &Account, folder: &str, query: &str) -> Result<Vec<Hit>> {
    let token = crate::oauth::directory_token(acc).await?;
    // Le caselle condivise si leggono dalla loro casella, con l'accesso dell'utente
    let base = match acc.shared_of {
        Some(_) => format!("{GRAPH}/users/{}", acc.email),
        None => format!("{GRAPH}/me"),
    };
    let fid = folder_id(&base, &token, &acc.id, folder).await?;
    let q = query.replace(['"', '\\'], " ");
    let url = reqwest::Url::parse_with_params(
        &format!("{base}/mailFolders/{fid}/messages"),
        &[
            ("$search", format!("\"{}\"", q.trim())),
            ("$top", "40".into()),
            ("$select", "internetMessageId,receivedDateTime".into()),
        ],
    )
    .map_err(|e| AppError::msg(e.to_string()))?;
    let v = get(url.as_str(), &token).await?;
    Ok(v["value"].as_array().map(|a| a.iter().filter_map(hit).collect()).unwrap_or_default())
}

fn hit(m: &Value) -> Option<Hit> {
    let id = m["internetMessageId"].as_str()?.trim().trim_start_matches('<').trim_end_matches('>');
    let day = chrono::DateTime::parse_from_rfc3339(m["receivedDateTime"].as_str()?).ok()?.date_naive();
    (!id.is_empty()).then(|| Hit { message_id: id.to_string(), day })
}

#[cfg(test)]
mod tests {
    #[test]
    fn graph_message_is_mapped() {
        let h = super::hit(&serde_json::json!({ "internetMessageId": "<abc@x.it>", "receivedDateTime": "2026-10-27T09:24:00Z" })).unwrap();
        assert_eq!(h.message_id, "abc@x.it");
        assert_eq!(h.day.to_string(), "2026-10-27");
    }
}
