use crate::provider_schema::valid_schema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowLimits {
    pub reads: usize,
    pub turns: usize,
    pub parallel: usize,
    pub images: usize,
    pub image_bytes: usize,
    pub image_total_bytes: usize,
    pub read_bytes: usize,
    pub read_total_bytes: usize,
    pub total_bytes: usize,
    pub argument_bytes: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GeneralProfile {
    pub argument_bytes: usize,
    pub parallel: usize,
    pub corrections: usize,
    pub reads: usize,
    pub request_reads: usize,
    pub transfers: usize,
    pub read_bytes: usize,
    pub read_total_bytes: usize,
    pub large_read_bytes: usize,
    pub large_read_total_bytes: usize,
    pub image_sources: usize,
    pub attachment_bytes: usize,
    pub attachment_mimes: Vec<String>,
    pub attachment_positions: usize,
    pub reply_bytes: usize,
    pub request_ms: u64,
    tools: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowProtocol {
    pub limits: WorkflowLimits,
    tools: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MaterialProfile {
    pub tool: String,
    leaf: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewProfile {
    read_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profiles {
    pub material_only: MaterialProfile,
    pub general: GeneralProfile,
    pub workflow: WorkflowProtocol,
    review_only: ReviewProfile,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PromptTemplates {
    pub studio: String,
    pub material: String,
    pub workflow: String,
    tool_image: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Effect {
    Read,
    Stage,
    Session,
    Durable,
    External,
    Transfer,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Dispatch {
    Execute,
    Workspace,
    Stage,
    Workflow,
    WorkflowStep,
    WorkflowAttach,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Profile {
    MaterialOnly,
    General,
    ReviewOnly,
    Workflow,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ModelScope {
    pub images: bool,
    pub selection: bool,
    pub used_view: bool,
    pub build_operations: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SelectionChange {
    pub clear_field: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ModelPolicy {
    pub dispatch: Option<Dispatch>,
    pub confirm: bool,
    pub correct_required: bool,
    selection: bool,
    build_operations: bool,
    pub one_shot_view: bool,
    pub large_result: bool,
    pub selection_change: Option<SelectionChange>,
    argument_bytes: Option<usize>,
    general: Option<usize>,
    workflow: Option<usize>,
    material_input: Option<Value>,
}

#[derive(Deserialize)]
struct Condition {
    field: String,
    equals: Value,
}

#[derive(Deserialize)]
struct Variant {
    when: Condition,
    effect: Effect,
    parallel: bool,
}

#[derive(Deserialize)]
struct Presence {
    field: String,
    present: bool,
}

#[derive(Deserialize)]
struct Binding {
    when: Option<Presence>,
    fields: HashMap<String, String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ResultKind {
    Json,
    File,
    Image,
    Images,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ImageLimit {
    ImageBytes,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultPolicy {
    pub kind: ResultKind,
    #[serde(default)]
    pub mimes: Vec<String>,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    model_image_bytes: usize,
    image_limit: Option<ImageLimit>,
    caption: Option<String>,
    #[serde(default)]
    binding: Vec<Binding>,
}

impl ResultPolicy {
    pub fn has_images(&self) -> bool {
        matches!(self.kind, ResultKind::Image | ResultKind::Images)
    }

    pub fn model_limit(&self) -> usize {
        match self.image_limit {
            Some(ImageLimit::ImageBytes) => catalog().profiles.workflow.limits.image_bytes,
            None => self.model_image_bytes,
        }
    }

    pub fn caption(&self, id: &str) -> String {
        let prefix = self
            .caption
            .as_deref()
            .unwrap_or(&catalog().prompts.tool_image);
        format!("{prefix}{id}")
    }

    pub fn matches(&self, args: &Value, metadata: &Value) -> bool {
        self.binding
            .iter()
            .find(|binding| {
                binding
                    .when
                    .as_ref()
                    .is_none_or(|when| args.get(&when.field).is_some() == when.present)
            })
            .is_none_or(|binding| {
                binding.fields.iter().all(|(input, output)| {
                    args.get(input)
                        .is_none_or(|value| metadata.get(output) == Some(value))
                })
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Leaf {
    pub id: String,
    wire: WireTool,
    exposure: Exposure,
    input_budget: usize,
    effect: Effect,
    parallel: bool,
    #[serde(default)]
    variants: Vec<Variant>,
    pub model: ModelPolicy,
    pub result: ResultPolicy,
}

impl Leaf {
    pub fn resolve(&self, args: &Value) -> (Effect, bool) {
        self.variants
            .iter()
            .find(|variant| args.get(&variant.when.field) == Some(&variant.when.equals))
            .map_or((self.effect, self.parallel), |variant| {
                (variant.effect, variant.parallel)
            })
    }

    pub fn argument_bytes(&self, profile: Profile) -> usize {
        let profiles = &catalog().profiles;
        let limit = if profile == Profile::Workflow {
            let limits = &profiles.workflow.limits;
            if self.effect == Effect::Read { limits.read_bytes } else { limits.argument_bytes }
        } else {
            self.model.argument_bytes.unwrap_or(profiles.general.argument_bytes)
        };
        limit.min(self.input_budget)
    }

    pub fn valid_parameters(&self, parameters: &Value, args: &Value) -> bool {
        let open = self.exposure.kind == "domain" && self.exposure.domain.as_deref() == Some("workflow");
        valid_schema(args, parameters, open)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTool {
    name: String,
    description: String,
    input_schema: Value,
}

#[derive(Deserialize)]
struct Exposure {
    kind: String,
    domain: Option<String>,
    action: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    tools: Vec<WireTool>,
    wire_groups: HashMap<String, Vec<String>>,
    leaves: HashMap<String, Leaf>,
    prompt_templates: PromptTemplates,
    profiles: Profiles,
}

pub(crate) struct Catalog {
    wire: HashMap<String, WireTool>,
    wire_groups: HashMap<String, Vec<String>>,
    leaves: HashMap<String, Leaf>,
    pub prompts: PromptTemplates,
    pub profiles: Profiles,
}

pub(crate) struct Offered<'a> {
    pub leaf: &'a Leaf,
    pub parameters: Value,
    description: &'a str,
}

impl Offered<'_> {
    pub fn valid(&self, args: &Value) -> bool {
        self.leaf.valid_parameters(&self.parameters, args)
    }

    pub fn missing(&self, args: &Value) -> bool {
        self.leaf.model.correct_required && missing_required(&self.parameters, args)
    }
}

pub(crate) fn missing_required(schema: &Value, args: &Value) -> bool {
    schema["required"].as_array().is_some_and(|fields| {
        fields
            .iter()
            .filter_map(Value::as_str)
            .any(|field| args.get(field).is_none())
    })
}

impl Catalog {
    fn names(&self, profile: Profile) -> &[String] {
        match profile {
            Profile::MaterialOnly => std::slice::from_ref(&self.profiles.material_only.tool),
            Profile::General | Profile::ReviewOnly => &self.profiles.general.tools,
            Profile::Workflow => &self.profiles.workflow.tools,
        }
    }

    pub fn leaf(&self, name: &str) -> Option<&Leaf> {
        self.leaves.get(name)
    }

    pub(crate) fn can_offer(&self, leaf: &Leaf, profile: Profile, scope: ModelScope) -> bool {
        let model = &leaf.model;
        let member = match profile {
            Profile::MaterialOnly => leaf.id == self.profiles.material_only.leaf,
            Profile::Workflow => model.workflow.is_some(),
            Profile::General | Profile::ReviewOnly => model.general.is_some(),
        };
        member
            && (scope.images || !leaf.result.has_images())
            && (!model.one_shot_view || !scope.used_view)
            && (!model.selection || scope.selection)
            && (!model.build_operations || scope.build_operations)
            && (profile != Profile::ReviewOnly || !self.profiles.review_only.read_only ||
                leaf.id == "domain_call" || leaf.effect == Effect::Read || leaf.variants.iter().any(|variant| variant.effect == Effect::Read))
    }

    fn parameters(&self, leaf: &Leaf, profile: Profile) -> Option<Value> {
        let schema = &leaf.wire.input_schema;
        if profile == Profile::ReviewOnly && leaf.id != "domain_call" && self.profiles.review_only.read_only {
            read_projection(leaf, schema)
        } else {
            Some(schema.clone())
        }
    }

    pub fn offered(&self, profile: Profile, scope: ModelScope, name: &str) -> Option<Offered<'_>> {
        if !self.names(profile).iter().any(|offered| offered == name) {
            return None;
        }
        let definition = self.wire.get(name)?;
        let leaves: Vec<_> = self.wire_groups.get(name)?.iter().filter_map(|id| self.leaf(id))
            .filter(|leaf| self.can_offer(leaf, profile, scope)).collect();
        let first = *leaves.first()?;
        let parameters = if profile == Profile::MaterialOnly {
            first.model.material_input.clone()?
        } else if leaves.len() == 1 {
            self.parameters(first, profile)?
        } else {
            let mut schema = definition.input_schema.clone();
            schema["oneOf"] = Value::Array(leaves.iter().filter_map(|leaf| self.parameters(leaf, profile)).collect());
            schema
        };
        let description = if profile == Profile::MaterialOnly {
            "Preview replacing one material in the active selection."
        } else {
            &definition.description
        };
        Some(Offered { leaf: first, parameters, description })
    }

    pub fn invocation<'a>(&self, profile: Profile, scope: ModelScope, name: &str, input: &'a Value) -> Option<(Offered<'_>, &'a Value)> {
        let wire = self.offered(profile, scope, name)?;
        let (leaf, args) = if name == "domain_call" {
            if !valid_schema(input, &wire.parameters, true) { return None; }
            let id = format!("{}.{}", input["domain"].as_str()?, input["action"].as_str()?);
            let leaf = self.leaf(&id)?;
            if leaf.exposure.kind != "domain" || leaf.exposure.domain.as_deref() != input["domain"].as_str()
                || leaf.exposure.action.as_deref() != input["action"].as_str() { return None; }
            (leaf, &input["args"])
        } else {
            let group = self.wire_groups.get(name)?;
            let leaf = if group.len() == 1 { wire.leaf }
                else { group.iter().filter_map(|id| self.leaf(id)).find(|leaf| branch_matches(&leaf.wire.input_schema, input))? };
            (leaf, input)
        };
        if !self.can_offer(leaf, profile, scope) { return None; }
        let parameters = self.parameters(leaf, profile)?;
        Some((Offered { leaf, parameters, description: &leaf.wire.description }, args))
    }

    pub fn tools(&self, profile: Profile, scope: ModelScope) -> Vec<Value> {
        self.names(profile).iter().filter_map(|name| self.offered(profile, scope, name).map(|offered|
            json!({"type":"function","function": {"name":name, "description":offered.description, "parameters":offered.parameters}})
        )).collect()
    }
}

fn branch_matches(schema: &Value, args: &Value) -> bool {
    let required = schema["required"].as_array();
    required.is_some_and(|required| required.iter().all(|key| {
        let Some(key) = key.as_str() else { return false; };
        args.get(key).is_some_and(|arg| schema["properties"][key].get("const").is_none_or(|value| value == arg))
    })) && schema["properties"]["edit"]["properties"]["kind"].get("const").is_none_or(|value| *value == args["edit"]["kind"])
}

fn read_projection(leaf: &Leaf, schema: &Value) -> Option<Value> {
    let conditions: Vec<Value> = leaf
        .variants
        .iter()
        .filter(|variant| (variant.effect == Effect::Read) != (leaf.effect == Effect::Read))
        .map(|variant| {
            json!({
                "properties": {(variant.when.field.clone()): {"const": variant.when.equals}},
                "required": [variant.when.field],
            })
        })
        .collect();
    if conditions.is_empty() {
        return (leaf.effect == Effect::Read).then(|| schema.clone());
    }
    let mut projection = schema.clone();
    let mut all = schema["allOf"].as_array().cloned().unwrap_or_default();
    if leaf.effect == Effect::Read {
        all.extend(
            conditions
                .into_iter()
                .map(|condition| json!({"not":condition})),
        );
    } else {
        all.push(json!({"anyOf":conditions}));
    }
    projection["allOf"] = json!(all);
    Some(projection)
}

pub(crate) fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let projection: Projection = serde_json::from_str(include_str!(
            "../../../relay/generated/catalog.runtime.json"
        ))
        .expect("valid generated tool catalog");
        Catalog {
            wire: projection
                .tools
                .into_iter()
                .map(|tool| (tool.name.clone(), tool))
                .collect(),
            wire_groups: projection.wire_groups,
            leaves: projection.leaves,
            prompts: projection.prompt_templates,
            profiles: projection.profiles,
        }
    })
}
