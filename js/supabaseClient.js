// Pinned to one exact version so a library update can't change behaviour by surprise.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.118.0";
 
import {
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY
} from "./config.js";
 
export const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY
);
 