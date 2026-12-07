//! Converter registry: the model directories on disk, read as a list of
//! available converter protocols.
//!
//! The models root holds one directory per capability — `text`, `image`,
//! `speech`, `music`, `video`, `asr` — and each of those holds one directory
//! per converter. A converter directory is self-contained: its `model.json`
//! carries the metadata and names the protocol adapter script beside it, so a
//! script is added by dropping a directory in and removed by taking one out.
//! A directory without a readable `model.json` is skipped rather than failing
//! the read: the rest of the directory is still worth showing.
//!
//! Everything a converter declares is data. The names it goes by in each
//! language, where it sits in a list, where its credential travels, and which
//! features it has all live in its own document, so the program holds no table
//! of protocols to keep in step with them.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// The capability directories a models root holds, in the order a list reads.
///
/// A directory this build does not know — `audio`, from before sound was split
/// in two — is never read, which leaves a tree deployed by an older build
/// harmlessly in place.
pub const CAPABILITY_DIRS: [&str; 6] = ["text", "image", "speech", "music", "video", "asr"];

/// Where a converter's credential travels, as its `model.json` declares it.
///
/// A converter that says nothing gets the usual arrangement: a bearer token in
/// `Authorization`. The key itself never reaches a script; this only says which
/// header the host puts it in, and only for addresses inside the configured
/// origin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSpec {
    /// The header the credential rides in. Empty means the endpoint takes no
    /// credential at all.
    pub header: String,
    /// What precedes the key in that header, `Bearer` by convention. Empty
    /// means the header carries the key itself.
    pub scheme: String,
}

impl Default for AuthSpec {
    fn default() -> Self {
        Self {
            header: "Authorization".to_string(),
            scheme: "Bearer".to_string(),
        }
    }
}

impl AuthSpec {
    /// Whether this arrangement is one a request can be sent with: a header
    /// name is a token, and an empty header is how a converter declines one.
    fn is_sendable(&self) -> bool {
        if self.header.is_empty() {
            return true;
        }
        !self.header.is_empty()
            && self
                .header
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && self.scheme.chars().all(|c| !c.is_control())
    }
}

/// The order a converter without one is listed in: after every converter that
/// states its own, so a reader's addition does not displace a shipped one.
fn default_order() -> u32 {
    1000
}

/// The version a prompt contract starts at, which is what a cache of rewrites
/// keys its answers by: a document that changes its rules and does not say so
/// would otherwise keep serving words written under the old ones.
fn default_prompt_rewrite_version() -> u32 {
    1
}

/// One setting a converter declares: a switch of the protocol that belongs to
/// a model configuration rather than to any one ask.
///
/// The declaration says enough for a settings form to draw the field without
/// knowing the protocol — a key, one of the three shapes a form can draw, the
/// words it goes by, and what leaving it alone means. The value a reader sets
/// travels with the model and is merged into every request that does not
/// state the key itself, so the converter reads it as an ordinary parameter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParameterDecl {
    /// The parameter name the script reads, and the key a model stores.
    pub key: String,
    /// `boolean`, `integer`, `number`, or `text`.
    #[serde(rename = "type")]
    pub kind: String,
    /// The name it goes by per language, keyed by locale; the key stands in
    /// where no label for the reader's language is given.
    #[serde(default)]
    pub label: HashMap<String, String>,
    /// One line about what it does, per language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<HashMap<String, String>>,
    /// What the model sends when the configuration says nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<serde_json::Value>,
}

/// Whether a declared parameter is one a form can draw and a model can store.
///
/// A key is a parameter name, so it is a short token rather than free text; a
/// default has to be the kind the declaration names, or a form would show one
/// shape and send another.
fn parameter_declared_well(parameter: &ParameterDecl) -> bool {
    let key = parameter.key.trim();
    let key_ok = !key.is_empty()
        && key.chars().count() <= 64
        && key
            .chars()
            .all(|held| held.is_ascii_alphanumeric() || held == '_' || held == '-' || held == '.');
    let kind_ok = matches!(
        parameter.kind.as_str(),
        "boolean" | "integer" | "number" | "text"
    );
    let labels_well = |labels: &HashMap<String, String>| {
        labels
            .iter()
            .all(|(locale, label)| !locale.trim().is_empty() && !label.trim().is_empty())
    };
    let labels_ok =
        labels_well(&parameter.label) && parameter.hint.as_ref().is_none_or(labels_well);
    let default_ok = parameter
        .default
        .as_ref()
        .is_none_or(|value| match parameter.kind.as_str() {
            "boolean" => value.is_boolean(),
            "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
            "number" => value.as_f64().is_some_and(f64::is_finite),
            "text" => value.is_string(),
            _ => false,
        });
    key_ok && kind_ok && labels_ok && default_ok
}

/// Whether a converter's parameters are a declaration a form can offer: each
/// one is drawable, and no two claim the same key.
fn parameters_declared_well(parameters: &[ParameterDecl]) -> bool {
    let mut keys = std::collections::HashSet::new();
    parameters
        .iter()
        .all(|parameter| parameter_declared_well(parameter) && keys.insert(parameter.key.trim()))
}

/// What a converter's `model.json` declares about rewriting a prompt before
/// it is sent: the file beside it that holds the model's own contract, the
/// parts of that contract this build can check, and the version of both.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRewriteDecl {
    /// The guide's filename, bare and beside the document — the same rule a
    /// script follows, for the same reason.
    pub guide: String,
    /// What can be checked without reading the guide: the language the body
    /// is written in, the tag that marks spoken words, whether negative
    /// instructions bait the model. Read by whichever part of the program
    /// knows the feature, so a check this build does not know is kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<serde_json::Value>,
    #[serde(default = "default_prompt_rewrite_version")]
    pub version: u32,
}

/// One protocol's prompt contract as the rest of the program reads it: the
/// guide's words rather than the name of a file, so a caller does not have to
/// know where converters are kept on this machine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRewrite {
    pub guide: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<serde_json::Value>,
    pub version: u32,
}

/// What a converter declares about itself beyond speaking its protocol.
///
/// These are read by whichever part of the program knows the feature, so a
/// name the program does not know is kept in `extra` rather than dropped. A
/// built-in converter's document must not put anything there: a misspelled
/// flag would otherwise be silently ignored, which is exactly what this type
/// exists to prevent. A converter of the reader's own may still declare a
/// flag a later build understands.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    /// The protocol maps native tool calls rather than the JSON fallback.
    #[serde(default, skip_serializing_if = "is_false")]
    pub tool_calling: bool,
    /// A voice has to be named; there is no default to fall back on.
    #[serde(default, skip_serializing_if = "is_false")]
    pub needs_voice: bool,
    /// The voice is copied from a reference recording rather than named.
    #[serde(default, skip_serializing_if = "is_false")]
    pub needs_reference_audio: bool,
    /// The protocol takes reference recordings of its speakers beside the
    /// picture, so a film's voices can be guided clip by clip. A video
    /// protocol sets this when its service accepts an audio reference; the
    /// reference is optional, so a clip without one still renders.
    #[serde(default, skip_serializing_if = "is_false")]
    pub audio_reference: bool,
    /// The longest clip the protocol still reads a recording over.
    ///
    /// A service that conditions more rows per window caps a clip carrying a
    /// voice reference shorter than a picture-only one. The window is the
    /// converter's own, not the app's: a protocol that names none is read at
    /// any length, up to the model's own clip window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_reference_seconds: Option<u32>,
    /// How many speakers' recordings the protocol reads in one clip.
    ///
    /// A service that conditions its lanes per recording takes only a few,
    /// and the number is the converter's own: a protocol that names none is
    /// given every recorded speaker the piece holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_reference_speakers: Option<u32>,
    /// The protocol can carry a mask beside the picture it edits.
    #[serde(default, skip_serializing_if = "is_false")]
    pub mask: bool,
    /// The protocol takes a picture beside the words, so a kept picture can
    /// be handed back to be changed rather than only described again.
    #[serde(default, skip_serializing_if = "is_false")]
    pub image_input: bool,
    /// The protocol answers through the task registry rather than in the
    /// call that asked. Video and recognition always do; an image protocol
    /// that needs a poll says so here.
    #[serde(default, skip_serializing_if = "is_false")]
    pub job: bool,
    /// The protocol edits a film: it takes a control video beside the words
    /// and answers with that film changed.
    ///
    /// The half of a segment repaint that decides whether there is anything
    /// to do at all. A video protocol that says nothing here is never asked
    /// to repaint a stretch of a film, however well its service might do it:
    /// an entry is opened on a declaration, not on a guess.
    #[serde(default, skip_serializing_if = "is_false")]
    pub video_edit: bool,
    /// The protocol takes the stretch of the control video to work on, so a
    /// window can be repainted without this machine cutting it out first.
    ///
    /// A protocol that edits video but does not say this is served the cut
    /// window instead, which is the other path a repaint can take.
    #[serde(default, skip_serializing_if = "is_false")]
    pub time_range: bool,
    /// The length of what the protocol answers can be asked for.
    ///
    /// Read as a warning rather than as a gate: a protocol that cannot be
    /// told how long its answer should be still repaints, but the answer may
    /// come back a different length from the stretch it was asked about, and
    /// a splice refuses that unless a reader says to retime it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub duration_control: bool,
    /// Flags this build does not know. Kept so a converter written for a
    /// later build still loads here, and warned about from the registry.
    #[serde(flatten)]
    pub extra: std::collections::HashMap<String, serde_json::Value>,
}

impl Features {
    /// Whether the document declared nothing at all.
    pub fn is_empty(&self) -> bool {
        !self.tool_calling
            && !self.needs_voice
            && !self.needs_reference_audio
            && !self.audio_reference
            && self.audio_reference_seconds.is_none()
            && self.audio_reference_speakers.is_none()
            && !self.mask
            && !self.image_input
            && !self.job
            && !self.video_edit
            && !self.time_range
            && !self.duration_control
            && self.extra.is_empty()
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// One converter's `model.json`.
///
/// The identifier is the name of the directory the document sits in, so the
/// document does not repeat it. `script` locates the protocol adapter Lua file
/// relative to that same directory — usually a bare filename beside the
/// document, which is what this module joins it onto.
///
/// Everything a converter declares beyond the script — the names it goes by in
/// each language, where it sits in a list, where its credential travels, which
/// features it has — is data rather than a table in the program, because these
/// are the facts that differ between converters and change when one is added.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfig {
    /// The name it goes by where no label for the reader's language is given,
    /// and in the program's own messages.
    pub display_name: String,
    /// The name it goes by per language, keyed by locale: `{"zh": "..."}`.
    /// A language without an entry falls back to `displayName`.
    #[serde(default)]
    pub labels: HashMap<String, String>,
    pub url_example: String,
    pub script: String,
    /// Where it sits among the converters of its capability, ascending, ties
    /// broken by name.
    #[serde(default = "default_order")]
    pub order: u32,
    /// Where its credential travels. Absent means `Authorization: Bearer`.
    #[serde(default)]
    pub auth: AuthSpec,
    /// What a converter declares about itself beyond speaking its protocol,
    /// read by whichever part of the program knows that feature.
    #[serde(default)]
    pub features: Features,
    /// The protocol switches a model configuration may set, in the order a
    /// form draws them. Empty leaves the configuration with nothing of its
    /// own to say beyond the fields every model has.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<ParameterDecl>,
    /// The model's own contract for a prompt, where the protocol has one: a
    /// prompt written for it may have to be rewritten into a shape the model
    /// reads rather than one a provider's wire format suggests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_rewrite: Option<PromptRewriteDecl>,
    /// The version of the built-in converter this document was deployed
    /// from, written for a built-in and absent for a directory a reader
    /// wrote by hand. Zero when absent, so any built-in version may take the
    /// place of a document that does not claim one.
    #[serde(default)]
    pub version: u32,
}

/// One protocol entry, as the rest of the program reads it: the converter's
/// capability is the group key it hangs under, its identifier is the map key,
/// and `script` is the path from the models root to the adapter script.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolEntry {
    pub script: String,
    pub display_name: String,
    pub labels: HashMap<String, String>,
    pub url_example: String,
    pub order: u32,
    pub auth: AuthSpec,
    pub features: Features,
    /// The protocol switches a configuration may set, as it declared them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<ParameterDecl>,
    /// The protocol's prompt contract, with the guide's words already read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_rewrite: Option<PromptRewrite>,
}

/// Protocols grouped by capability: `text`, `image`, `audio`, `video`, `asr`.
pub type ProtocolGroups = HashMap<String, HashMap<String, ProtocolEntry>>;

/// Whether a `model.json` `script` value names a file in the document's own
/// directory: a bare filename, and not the document itself.
pub fn script_name_beside(script: &str) -> bool {
    let file_name = Path::new(script).file_name();
    file_name == Some(std::ffi::OsStr::new(script)) && !script.is_empty() && script != "model.json"
}

/// A prompt guide's words, when the document names one that sits beside it.
///
/// A guide that is missing, empty, or named with a path that climbs out of the
/// converter's directory is no contract at all: the protocol still speaks its
/// wire shape, and the rewrite step is simply not offered for it.
fn read_guide(dir: &Path, name: &str) -> Option<String> {
    if !script_name_beside(name) {
        return None;
    }
    let text = std::fs::read_to_string(dir.join(name)).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Whether a document says anything unusable about itself: a label with
/// nothing in it would render as a blank choice, and a credential header a
/// request cannot carry would fail only once a call was made.
fn declared_well(config: &ModelConfig) -> bool {
    let labelled = config
        .labels
        .iter()
        .all(|(locale, label)| !locale.trim().is_empty() && !label.trim().is_empty());
    labelled && config.auth.is_sendable() && parameters_declared_well(&config.parameters)
}

/// Holds the loaded registry state.
pub struct ConverterRegistry {
    protocols: ProtocolGroups,
}

impl ConverterRegistry {
    /// Reads every capability directory under the models root and every
    /// converter directory inside them. Never fails: an unreadable directory,
    /// a missing `model.json`, or one that does not parse is left out, and a
    /// root that does not exist yet yields an empty registry.
    pub fn load(root: &Path) -> Self {
        let mut protocols: ProtocolGroups = HashMap::new();
        for capability in CAPABILITY_DIRS {
            let group = Self::load_capability(&root.join(capability));
            if !group.is_empty() {
                protocols.insert(capability.to_string(), group);
            }
        }
        Self { protocols }
    }

    /// Reads one capability directory: each subdirectory that holds a
    /// readable `model.json` becomes an entry, keyed by the directory name.
    fn load_capability(dir: &Path) -> HashMap<String, ProtocolEntry> {
        let mut group = HashMap::new();
        let Ok(entries) = std::fs::read_dir(dir) else {
            return group;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let Some(id) = entry.file_name().into_string().ok() else {
                continue;
            };
            if let Some(entry) = Self::load_converter(&entry.path(), dir) {
                group.insert(id, entry);
            }
        }
        group
    }

    /// Reads one converter directory's `model.json`. `capability_dir` is the
    /// directory it sits in, named in the script path so every entry can be
    /// resolved against the models root alone.
    ///
    /// The script is a bare filename beside the document — one that climbs
    /// out of the converter's own directory, or names the document itself,
    /// is refused rather than followed. A document that says something
    /// unusable about itself — a blank label, a header a request cannot be
    /// sent with — is refused the same way, because a form offering half of
    /// what it declared is worse than a converter that is plainly absent.
    fn load_converter(dir: &Path, capability_dir: &Path) -> Option<ProtocolEntry> {
        let text = std::fs::read_to_string(dir.join("model.json")).ok()?;
        let config: ModelConfig = serde_json::from_str(&text).ok()?;
        if !script_name_beside(&config.script) || !declared_well(&config) {
            return None;
        }
        let capability = capability_dir.file_name()?.to_str()?;
        let id = dir.file_name()?.to_str()?;
        let prompt_rewrite = config.prompt_rewrite.as_ref().and_then(|declared| {
            let guide = read_guide(dir, &declared.guide);
            if guide.is_none() {
                tracing::warn!(
                    converter = id,
                    guide = %declared.guide,
                    "converter declares a prompt guide this build cannot read"
                );
            }
            guide.map(|guide| PromptRewrite {
                guide,
                checks: declared.checks.clone(),
                version: declared.version,
            })
        });
        if !config.features.extra.is_empty() {
            let mut unknown: Vec<&String> = config.features.extra.keys().collect();
            unknown.sort();
            tracing::warn!(
                converter = id,
                features = ?unknown,
                "converter declares features this build does not know"
            );
        }
        Some(ProtocolEntry {
            script: format!("{capability}/{id}/{}", config.script),
            display_name: config.display_name,
            labels: config.labels,
            url_example: config.url_example,
            order: config.order,
            auth: config.auth,
            features: config.features,
            parameters: config.parameters,
            prompt_rewrite,
        })
    }

    /// The protocols grouped by capability: `text` → id → entry.
    pub fn protocols(&self) -> &ProtocolGroups {
        &self.protocols
    }

    /// The protocols one capability offers, empty when it offers none.
    pub fn protocols_for(&self, capability: &str) -> Option<&HashMap<String, ProtocolEntry>> {
        self.protocols.get(capability)
    }

    /// Finds a protocol entry by id across every capability. Ids are unique
    /// in practice — one script speaks one endpoint shape — so the first hit
    /// is the hit.
    pub fn find(&self, id: &str) -> Option<&ProtocolEntry> {
        self.protocols.values().find_map(|group| group.get(id))
    }
}

/// What the protocol behind one model declares about itself.
///
/// Read from the models tree this process was deployed with, and from the
/// same root the gateway reads before it places a call, so what a preflight
/// is told and what a generation is sent cannot disagree. A protocol with no
/// directory behind it — or a machine whose tree was never deployed —
/// declares nothing, which every feature reads as "not offered".
pub fn declared_features(protocol: &crate::metadata::Protocol) -> Features {
    let Some(root) = super::adapter::converter_root() else {
        return Features::default();
    };
    ConverterRegistry::load(root)
        .find(protocol.wire_name())
        .map(|entry| entry.features.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, converter: &str, model_json: &str, script: Option<&str>) {
        let converter_dir = dir.join(converter);
        std::fs::create_dir_all(&converter_dir).unwrap();
        std::fs::write(converter_dir.join("model.json"), model_json).unwrap();
        if let Some(name) = script {
            std::fs::write(converter_dir.join(name), "-- lua").unwrap();
        }
    }

    #[test]
    fn reads_every_converter_directory_under_its_capability() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("text"),
            "gemini",
            r#"{"displayName": "Gemini", "urlExample": "https://example.com", "script": "gemini.lua", "version": 1}"#,
            Some("gemini.lua"),
        );
        write(
            &dir.path().join("video"),
            "bailianVideo",
            r#"{"displayName": "Bailian Video", "urlExample": "https://example.com/bailian", "script": "bailian-video.lua", "version": 2}"#,
            Some("bailian-video.lua"),
        );
        // A converter whose document does not parse is left out, and the rest
        // of the directory is still read.
        write(&dir.path().join("text"), "broken", "{not json", None);

        let registry = ConverterRegistry::load(dir.path());
        assert_eq!(registry.protocols().len(), 2);
        assert!(registry
            .protocols_for("text")
            .unwrap()
            .contains_key("gemini"));
        assert!(!registry
            .protocols_for("text")
            .unwrap()
            .contains_key("broken"));
        assert!(registry.find("broken").is_none());
        assert_eq!(
            registry.find("bailianVideo").unwrap().script,
            "video/bailianVideo/bailian-video.lua"
        );
        assert_eq!(registry.find("gemini").unwrap().display_name, "Gemini");
    }

    #[test]
    fn a_converter_without_a_readable_document_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("audio/no-document")).unwrap();
        // A loose file where a converter directory is expected is not one.
        std::fs::write(dir.path().join("audio").join("stray.lua"), "-- lua").unwrap();

        let registry = ConverterRegistry::load(dir.path());
        assert!(registry.protocols().is_empty());
        assert!(registry.find("no-document").is_none());
    }

    #[test]
    fn a_root_that_does_not_exist_reads_empty() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ConverterRegistry::load(&dir.path().join("models"));
        assert!(registry.protocols().is_empty());
        assert!(registry.protocols_for("text").is_none());
    }

    #[test]
    fn a_directory_left_in_the_root_is_not_a_capability() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("script-backup"),
            "gemini",
            r#"{"displayName": "Gemini", "urlExample": "https://example.com", "script": "gemini.lua"}"#,
            None,
        );
        let registry = ConverterRegistry::load(dir.path());
        assert!(registry.protocols().is_empty());
    }

    #[test]
    fn a_script_that_would_climb_out_of_its_directory_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("text"),
            "wanderer",
            r#"{"displayName": "Wanderer", "urlExample": "https://example.com", "script": "../../../etc/passwd"}"#,
            None,
        );
        write(
            &dir.path().join("text"),
            "absolute",
            r#"{"displayName": "Absolute", "urlExample": "https://example.com", "script": "/etc/passwd"}"#,
            None,
        );
        let registry = ConverterRegistry::load(dir.path());
        assert!(registry.find("wanderer").is_none());
        assert!(registry.find("absolute").is_none());
    }

    #[test]
    fn only_a_bare_filename_sits_beside_the_document() {
        assert!(script_name_beside("bailian-video.lua"));
        assert!(!script_name_beside("../bailian-video.lua"));
        assert!(!script_name_beside("sub/bailian-video.lua"));
        assert!(!script_name_beside("/etc/passwd"));
        assert!(!script_name_beside("model.json"));
        assert!(!script_name_beside(""));
    }

    #[test]
    fn a_video_protocol_says_which_parts_of_a_repaint_it_can_do() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("video"),
            "editor",
            r#"{
              "displayName": "Editor",
              "urlExample": "https://example.com/videos",
              "script": "editor.lua",
              "features": {"videoEdit": true, "timeRange": true, "durationControl": true},
              "version": 1
            }"#,
            Some("editor.lua"),
        );
        // A protocol that edits a film but cannot be told which stretch of it.
        write(
            &dir.path().join("video"),
            "cutter",
            r#"{
              "displayName": "Cutter",
              "urlExample": "https://example.com/videos",
              "script": "cutter.lua",
              "features": {"videoEdit": true},
              "version": 1
            }"#,
            Some("cutter.lua"),
        );

        let registry = ConverterRegistry::load(dir.path());
        let editor = &registry.find("editor").unwrap().features;
        assert!(editor.video_edit);
        assert!(editor.time_range);
        assert!(editor.duration_control);
        let cutter = &registry.find("cutter").unwrap().features;
        assert!(cutter.video_edit);
        // Nothing said is nothing offered: the two a reader would have to ask
        // for are simply not there.
        assert!(!cutter.time_range);
        assert!(!cutter.duration_control);
        assert!(!cutter.is_empty());
    }

    #[test]
    fn what_a_document_declares_about_itself_is_what_the_entry_carries() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("image"),
            "wanImage",
            r#"{
              "displayName": "Alibaba Cloud · Bailian Image (Wan)",
              "labels": {"zh": "阿里云百炼 · 图像生成与编辑（万相）"},
              "urlExample": "https://{WorkspaceId}.example.com/images",
              "script": "wan-image.lua",
              "order": 20,
              "auth": {"header": "x-api-key", "scheme": ""},
              "features": {"mask": true, "imageInput": true, "audioReference": true, "audioReferenceSeconds": 11, "audioReferenceSpeakers": 3},
              "version": 1
            }"#,
            Some("wan-image.lua"),
        );

        let registry = ConverterRegistry::load(dir.path());
        let entry = registry.find("wanImage").unwrap();
        assert_eq!(entry.order, 20);
        assert_eq!(
            entry.labels.get("zh").map(String::as_str),
            Some("阿里云百炼 · 图像生成与编辑（万相）")
        );
        assert_eq!(
            entry.auth,
            AuthSpec {
                header: "x-api-key".into(),
                scheme: String::new()
            }
        );
        assert!(entry.features.mask);
        assert!(entry.features.image_input);
        assert!(entry.features.audio_reference);
        assert_eq!(entry.features.audio_reference_seconds, Some(11));
        assert_eq!(entry.features.audio_reference_speakers, Some(3));
    }

    #[test]
    fn a_declared_prompt_guide_is_read_into_the_entry() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("video"),
            "openaiH3",
            r#"{
              "displayName": "OpenAI H3",
              "urlExample": "https://example.com/v1/videos",
              "script": "openai-h3.lua",
              "promptRewrite": {
                "guide": "prompt-guide.md",
                "checks": {"bodyLanguage": "en", "dialogueTag": "d"},
                "version": 3
              }
            }"#,
            Some("openai-h3.lua"),
        );
        std::fs::write(
            dir.path().join("video/openaiH3/prompt-guide.md"),
            "Write the body in English.\n",
        )
        .unwrap();

        let registry = ConverterRegistry::load(dir.path());
        let declared = registry.find("openaiH3").unwrap().prompt_rewrite.as_ref();
        let declared = declared.expect("the guide was declared and sits beside the document");
        assert_eq!(declared.guide, "Write the body in English.");
        assert_eq!(declared.version, 3);
        assert_eq!(
            declared
                .checks
                .as_ref()
                .and_then(|checks| checks.get("dialogueTag"))
                .and_then(serde_json::Value::as_str),
            Some("d")
        );
    }

    #[test]
    fn a_guide_that_cannot_be_read_leaves_the_protocol_without_a_contract() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("video");
        for (id, guide) in [
            ("missing", "prompt-guide.md"),
            ("climbing", "../../../etc/passwd"),
            ("empty", "prompt-guide.md"),
        ] {
            write(
                &video,
                id,
                &format!(
                    r#"{{"displayName": "{id}", "urlExample": "https://example.com", "script": "{id}.lua",
                        "promptRewrite": {{"guide": "{guide}"}}}}"#
                ),
                Some(&format!("{id}.lua")),
            );
        }
        std::fs::write(video.join("empty/prompt-guide.md"), "   \n").unwrap();

        let registry = ConverterRegistry::load(dir.path());
        // Every protocol is still offered: the wire shape is sound, and only
        // the rewrite step is missing from the ones without a usable guide.
        for id in ["missing", "climbing", "empty"] {
            assert!(
                registry.find(id).unwrap().prompt_rewrite.is_none(),
                "{id} should offer no prompt contract"
            );
        }
    }

    #[test]
    fn a_declared_parameter_is_read_into_the_entry() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("video"),
            "filmer",
            r#"{
              "displayName": "Filmer",
              "urlExample": "https://example.com/video",
              "script": "filmer.lua",
              "parameters": [
                {
                  "key": "prompt_extend",
                  "type": "boolean",
                  "label": {"en": "Prompt extension", "zh": "提示词智能改写"},
                  "hint": {"en": "Let the service rewrite the prompt."},
                  "default": true
                }
              ]
            }"#,
            Some("filmer.lua"),
        );

        let entry = ConverterRegistry::load(dir.path())
            .find("filmer")
            .cloned()
            .unwrap();
        assert_eq!(entry.parameters.len(), 1);
        let switch = &entry.parameters[0];
        assert_eq!(switch.key, "prompt_extend");
        assert_eq!(switch.kind, "boolean");
        assert_eq!(
            switch.label.get("zh").map(String::as_str),
            Some("提示词智能改写")
        );
        assert_eq!(switch.default, Some(serde_json::Value::Bool(true)));
    }

    #[test]
    fn a_parameter_a_form_cannot_draw_leaves_the_protocol_out() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("video");
        for (id, parameters) in [
            ("unknown-type", r#"[{"key": "a", "type": "colour"}]"#),
            (
                "default-mismatch",
                r#"[{"key": "a", "type": "boolean", "default": "yes"}]"#,
            ),
            ("blank-key", r#"[{"key": " ", "type": "text"}]"#),
            (
                "duplicate",
                r#"[{"key": "a", "type": "boolean"}, {"key": "a", "type": "text"}]"#,
            ),
        ] {
            write(
                &video,
                id,
                &format!(
                    r#"{{"displayName": "{id}", "urlExample": "https://example.com", "script": "{id}.lua",
                        "parameters": {parameters}}}"#
                ),
                Some(&format!("{id}.lua")),
            );
        }

        let registry = ConverterRegistry::load(dir.path());
        for id in ["unknown-type", "default-mismatch", "blank-key", "duplicate"] {
            assert!(registry.find(id).is_none(), "{id} should not be offered");
        }
    }

    #[test]
    fn a_feature_this_build_does_not_know_is_kept_and_not_mistaken_for_one_it_does() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("text"),
            "typo",
            r#"{"displayName": "Typo", "urlExample": "https://example.com", "script": "typo.lua", "features": {"toolCallng": true}}"#,
            Some("typo.lua"),
        );

        let entry = ConverterRegistry::load(dir.path())
            .find("typo")
            .cloned()
            .unwrap();
        assert!(
            !entry.features.tool_calling,
            "the misspelling is not the flag"
        );
        assert_eq!(
            entry.features.extra.get("toolCallng"),
            Some(&serde_json::Value::Bool(true))
        );
    }

    #[test]
    fn a_document_that_says_nothing_gets_the_usual_arrangement() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("text"),
            "plain",
            r#"{"displayName": "Plain", "urlExample": "https://example.com", "script": "plain.lua"}"#,
            Some("plain.lua"),
        );

        let entry = ConverterRegistry::load(dir.path())
            .find("plain")
            .unwrap()
            .clone();
        // Listed after every converter that states an order of its own, and
        // credentialed the way most endpoints ask for it.
        assert_eq!(entry.order, 1000);
        assert_eq!(entry.auth, AuthSpec::default());
        assert!(entry.labels.is_empty());
        assert!(entry.features.is_empty());
    }

    #[test]
    fn a_document_that_declares_something_unusable_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path().join("text");
        write(
            &models,
            "blank-label",
            r#"{"displayName": "Blank", "labels": {"zh": "  "}, "urlExample": "https://example.com", "script": "a.lua"}"#,
            Some("a.lua"),
        );
        write(
            &models,
            "unsendable-auth",
            r#"{"displayName": "Unsendable", "urlExample": "https://example.com", "script": "b.lua", "auth": {"header": "not a header", "scheme": "Bearer"}}"#,
            Some("b.lua"),
        );

        let registry = ConverterRegistry::load(dir.path());
        assert!(registry.find("blank-label").is_none());
        assert!(registry.find("unsendable-auth").is_none());
        // An empty header is how a converter declines a credential, which is
        // a declaration rather than a defect.
        write(
            &models,
            "keyless",
            r#"{"displayName": "Keyless", "urlExample": "https://example.com", "script": "c.lua", "auth": {"header": "", "scheme": ""}}"#,
            Some("c.lua"),
        );
        let registry = ConverterRegistry::load(dir.path());
        assert!(registry.find("keyless").is_some());
    }
}
