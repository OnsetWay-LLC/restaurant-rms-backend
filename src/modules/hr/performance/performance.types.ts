export type ReviewStatus = 'draft' | 'submitted' | 'acknowledged';

export interface ReviewCriterion {
  id: string;
  name: string;
  description: string | null;
  weight: string;
  is_active: boolean;
  sort_order: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface PerformanceReview {
  id: string;
  employee_id: string;
  branch_id: string;
  period_from: string;
  period_to: string;
  status: ReviewStatus;
  overall_score: string | null;
  strengths: string | null;
  improvements: string | null;
  reviewer_comment: string | null;
  employee_comment: string | null;
  reviewer_user_id: string;
  submitted_at: Date | null;
  acknowledged_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ReviewScore {
  id: string;
  review_id: string;
  criterion_id: string;
  criterion_name: string;
  weight: string;
  score: number;
  comment: string | null;
}

export interface PerformanceReviewView extends PerformanceReview {
  employee_code: string;
  employee_full_name: string;
  reviewer_name: string | null;
}

export interface PerformanceReviewDetail extends PerformanceReviewView {
  scores: ReviewScore[];
}
