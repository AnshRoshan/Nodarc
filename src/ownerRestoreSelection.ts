// Local owner-console selection fence only. A token identifies one committed
// reviewable Storage visit, not a credential or a server authorization grant.
export type OwnerRestoreScope = Readonly<{ ownerEmail: string }>;
export type OwnerRestoreReview = Readonly<{ scope: OwnerRestoreScope; file: File }>;

export class OwnerRestoreSelection {
  private scope: OwnerRestoreScope | null = null;
  private picker: OwnerRestoreScope | null = null;
  private review: OwnerRestoreReview | null = null;

  enter(scope: OwnerRestoreScope | null) {
    if (this.scope === scope) return;
    this.scope = scope;
    this.picker = null;
    this.review = null;
  }
  current(scope: OwnerRestoreScope | null) { return scope != null && this.scope === scope; }
  beginPicker(scope: OwnerRestoreScope | null) {
    if (!scope || !this.current(scope) || this.review) return false;
    this.picker = scope;
    return true;
  }
  select(scope: OwnerRestoreScope | null, file: File): OwnerRestoreReview | null {
    if (!scope || !this.current(scope) || this.picker !== scope || this.review) return null;
    this.picker = null;
    this.review = Object.freeze({scope,file});
    return this.review;
  }
  cancel(review: OwnerRestoreReview) {
    if (!this.current(review.scope) || this.review !== review) return false;
    this.review = null;
    return true;
  }
  consume(review: OwnerRestoreReview): File | null {
    return this.cancel(review) ? review.file : null;
  }
}
