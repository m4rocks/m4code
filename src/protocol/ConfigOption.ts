// The protocol types: edited by hand, shared by the host and the client.

/**
 * A setting the agent lets the client change (`session/set_config_option`), such as the model or the effort.
 */
export type ConfigOption = { id: string, name: string, 
/**
 * What it is for, by ACP's categories: model, thought_level, mode, speed, or something else.
 */
category: string, current: string, 
/**
 * `(value, name)` of each choice.
 */
choices: Array<[string, string]>, };
