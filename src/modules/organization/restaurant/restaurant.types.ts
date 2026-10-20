export interface RestaurantProfile {
  id: string;
  name: string;
  legal_name: string | null;
  email: string | null;
  phone: string | null;
  commercial_registration_number: string | null;
  tax_number: string | null;
  country_code: string;
  currency_code: string;
  timezone: string;
  menu_languages: string[];
  created_at: Date;
  updated_at: Date;
}
