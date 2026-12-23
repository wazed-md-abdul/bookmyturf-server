export const USER_ROLES = ['player', 'owner', 'admin'] as const;
export type Role = (typeof USER_ROLES)[number];

export const BOOKING_STATUSES = [
  'Pending',
  'Paid',
  'Approved',
  'Completed',
  'Cancelled',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const SORT_KEYS = [
  'newest',
  'price_asc',
  'price_desc',
  'name_asc',
  'name_desc',
] as const;
export type TurfSortKey = (typeof SORT_KEYS)[number];

export interface UserRow {
  id: number;
  name: string;
  email: string;
  password_hash: string | null;
  google_id: string | null;
  role: Role;
  avatar_url: string | null;
  avatar_public_id?: string | null;
  phone: string | null;
  city: string | null;
  bio: string;
  preferred_position: string | null;
  business_name: string | null;
  profile_completed: boolean;
  is_featured: boolean;
  is_flagged: boolean;
  flag_reason: string | null;
  flagged_at: Date | null;
  is_blocked: boolean;
  created_at: Date;
}

export interface SafeUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  avatar_url: string | null;
  avatar_public_id?: string | null;
  phone: string | null;
  city: string | null;
  bio: string;
  preferred_position: string | null;
  business_name: string | null;
  profile_completed: boolean;
  is_featured: boolean;
  is_flagged: boolean;
  flag_reason: string | null;
  flagged_at: Date | null;
  is_blocked: boolean;
  created_at: Date;
}

export interface AuthTokenPayload {
  sub: number;
  role: Role;
  iat?: number;
  exp?: number;
}

export interface TurfRow {
  id: number;
  owner_id: number;
  owner_name?: string;
  name: string;
  area: string;
  size: string;
  price_per_hour: string | number;
  open_hour: number;
  close_hour: number;
  description: string;
  image_url: string | null;
  location_address?: string | null;
  latitude?: string | number | null;
  longitude?: string | number | null;
  is_featured?: boolean;
  featured_at?: Date | null;
  created_at: Date;
}

export interface TurfImageDTO {
  id: number;
  turf_id: number;
  url: string;
  public_id: string;
  sort_order: number;
  created_at: Date;
}

export interface TurfDTO {
  id: number;
  owner_id: number;
  owner_name?: string;
  name: string;
  area: string;
  size: string;
  price_per_hour: number;
  open_hour: number;
  close_hour: number;
  description: string;
  image_url: string | null;
  location_address: string | null;
  latitude: number | null;
  longitude: number | null;
  images?: TurfImageDTO[];
  is_featured: boolean;
  featured_at: Date | null;
  created_at: Date;
}

export interface TurfSlot {
  hour: number;
  label: string;
  price: number;
  available: boolean;
  status: BookingStatus | null;
}

export interface BookingRow {
  id: number;
  turf_id: number;
  player_id: number;
  date: string | Date;
  hour: number;
  amount: string | number;
  status: BookingStatus;
  created_at: Date;
  turf_name?: string;
  turf_area?: string;
  turf_size?: string;
  turf_image_url?: string | null;
  player_name?: string;
  player_email?: string;
  payment_status?: string | null;
  payment_tran_id?: string | null;
}

export interface BookingDTO extends Omit<BookingRow, 'date' | 'amount'> {
  date: string;
  amount: number;
}

export interface PaymentRow {
  id: number;
  booking_id: number;
  player_id: number;
  tran_id: string;
  val_id: string | null;
  amount: string | number;
  status: string;
  created_at: Date;
  player_name?: string;
  player_email?: string;
  booking_date?: string;
  booking_hour?: number;
  booking_status?: BookingStatus;
  turf_name?: string;
}

export interface PaymentDTO extends Omit<PaymentRow, 'amount'> {
  amount: number;
}

export interface OwnerStats {
  totalTurfs: number;
  totalBookings: number;
  pendingApprovals: number;
  approvedBookings: number;
  completedBookings: number;
  cancelledBookings: number;
  revenue: number;
}

export type FeatureRequestStatus = 'Pending' | 'Approved' | 'Rejected';
export type FeatureRequestType = 'turf' | 'profile';

export interface FeatureRequestDTO {
  id: number;
  owner_id: number;
  turf_id: number | null;
  request_type: FeatureRequestType;
  message: string;
  status: FeatureRequestStatus;
  admin_note: string | null;
  created_at: Date;
  updated_at: Date;
  owner_name?: string;
  owner_email?: string;
  owner_avatar_url?: string | null;
  owner_is_flagged?: boolean;
  owner_is_featured?: boolean;
  turf_name?: string | null;
  turf_area?: string | null;
  turf_is_featured?: boolean | null;
  message_count?: number;
  last_message?: string | null;
}

export interface RequestMessageDTO {
  id: number;
  request_id: number;
  sender_id: number;
  sender_role: 'owner' | 'admin';
  sender_name: string;
  body: string;
  created_at: Date;
}

export interface FeaturedOwnerDTO {
  id: number;
  name: string;
  avatar_url: string | null;
  city: string | null;
  business_name: string | null;
  bio: string;
  turf_count: number;
}

export interface AdminStats {
  totalUsers: number;
  totalPlayers: number;
  totalOwners: number;
  blockedUsers: number;
  flaggedUsers: number;
  pendingFeatureRequests: number;
  featuredTurfs: number;
  totalTurfs: number;
  totalBookings: number;
  activeBookings: number;
  completedBookings: number;
  totalPayments: number;
  paidPayments: number;
  totalRevenue: number;
}

export interface ValidationDetail {
  field: string;
  message: string;
}

export interface PgError extends Error {
  code?: string;
  type?: string;
  status?: number;
  statusCode?: number;
}
