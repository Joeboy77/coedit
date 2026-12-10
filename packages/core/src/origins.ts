export const LOCAL_ORIGIN = Symbol('coedit.local');
export const REMOTE_ORIGIN = Symbol('coedit.remote');
export class AcceptedSuggestion {
  constructor(readonly authorId: string) {}
}
