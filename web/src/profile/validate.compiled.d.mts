export interface CompiledSchemaError {
  instancePath: string;
  schemaPath: string;
  keyword: string;
  params: Record<string, unknown>;
  message?: string;
}

export interface CompiledValidateFn {
  (data: unknown): boolean;
  errors?: CompiledSchemaError[] | null;
}

export declare const validateProfileSchema: CompiledValidateFn;
export declare const validateSnapshotSchema: CompiledValidateFn;
