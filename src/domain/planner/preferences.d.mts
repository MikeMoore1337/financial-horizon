export interface PlannerPreferencesData {
  categories: string[];
  payment_reminders: { enabled: boolean; daysBefore: number[] };
}
export interface PlannerPreferencesEntity {
  id: string;
  kind: 'planner_preferences';
  entity_revision: number;
  data: PlannerPreferencesData;
}
export const DEFAULT_PLANNER_CATEGORIES: readonly string[];
export function validatePlannerPreferences(data: unknown): PlannerPreferencesData;
export function readPlannerPreferences(entities: readonly unknown[]): {
  entity: PlannerPreferencesEntity | null;
  data: PlannerPreferencesData;
};
