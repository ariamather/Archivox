export type Parameter = {
  type?: string | string[];
  anyOf?: Parameter[];
  allOf?: Parameter[];
  not?: Parameter;
  uniqueItems?: boolean;
  pattern?: string;
  properties?: Record<string, Parameter | undefined>;
  required?: string[];
  additionalProperties?: boolean | Parameter;
  items?: Parameter;
  minItems?: number;
  maxItems?: number;
  minProperties?: number;
  maxProperties?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: (number | string)[];
};

export function validValue(value: unknown, spec: Parameter, open?: boolean): boolean;
