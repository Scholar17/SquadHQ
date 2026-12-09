-- Weather alerts: on match day, a push to everyone who's In or Maybe when
-- rain is likely (60%+ at kick-off) or the air is poor (AQI 100+).
--
-- When it's sent, in the team's time zone:
--   - kick-off before 8 AM  -> 8 PM the evening before
--   - kick-off before 12 PM -> 7 AM on match day
--   - kick-off 12 PM or later -> 10 AM on match day
--
-- Only matches at a saved venue with latitude/longitude get one. SQL can't
-- call the weather APIs, so the push-dispatcher Edge Function does it:
--   1. weather_checks_due() lists the matches whose alert time has come;
--   2. it fetches the kick-off forecast (Open-Meteo) and the live air
--      quality near the venue (WAQI) and saves them in match_conditions,
--      once per match;
--   3. due_weather_push_notifications() turns a bad reading into pushes,
--      claimed with the rest by claim_push_notifications().
-- Good weather is saved too (so it's checked once) but sends nothing.

create table if not exists public.match_conditions (
  match_id uuid primary key references public.matches(id) on delete cascade,
  checked_at timestamptz not null default now(),
  -- Chance of rain at the kick-off hour, 0-100; null when unknown.
  rain_chance int check (rain_chance between 0 and 100),
  -- US AQI at the nearest station (within 25 km, read in the last 6 hours);
  -- null when there's no such reading.
  aqi int check (aqi >= 0),
  -- WAQI's main pollutant, e.g. 'pm25'.
  aqi_pollutant text
);

-- Written and read only by the service role (the Edge Function).
alter table public.match_conditions enable row level security;

-- When a match's weather alert goes out (see the top of this file).
create or replace function public.weather_alert_at(p_kickoff_at timestamptz, p_timezone text)
returns timestamptz
language sql
stable
as $$
  select (
    case
      when local::time < time '08:00' then local::date - 1 + time '20:00'
      when local::time < time '12:00' then local::date + time '07:00'
      else local::date + time '10:00'
    end
  ) at time zone p_timezone
  from (select p_kickoff_at at time zone p_timezone as local) k;
$$;

-- Matches to check now: alert time reached, kick-off still at least
-- 30 minutes away, a saved venue with coordinates, not checked yet.
create or replace function public.weather_checks_due()
returns table (match_id uuid, latitude double precision, longitude double precision, kickoff_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select m.id, v.latitude, v.longitude, m.kickoff_at
  from public.matches m
  join public.teams t on t.id = m.team_id
  join public.team_venues v on v.id = m.venue_id
  where v.latitude is not null
    and v.longitude is not null
    and m.kickoff_at > now() + interval '30 minutes'
    and now() >= public.weather_alert_at(m.kickoff_at, t.timezone)
    and not exists (select 1 from public.match_conditions c where c.match_id = m.id);
$$;

revoke execute on function public.weather_checks_due() from public, anon, authenticated;
grant execute on function public.weather_checks_due() to service_role;

create or replace function public.due_weather_push_notifications()
returns table (key text, profile_id uuid, title text, body text, route text, web_only boolean)
language sql
stable
security definer
set search_path = public
as $$
  with bad as (
    select
      m.id,
      m.opponent,
      m.kickoff_at,
      t.timezone,
      c.rain_chance >= 60 as rainy,
      c.aqi >= 100 as smoggy,
      c.rain_chance,
      c.aqi,
      c.aqi_pollutant
    from public.match_conditions c
    join public.matches m on m.id = c.match_id
    join public.teams t on t.id = m.team_id
    where c.checked_at > now() - interval '1 day'
      and m.kickoff_at > now()
      and (c.rain_chance >= 60 or c.aqi >= 100)
  )
  select
    'match_conditions:' || b.id || ':' || r.profile_id,
    r.profile_id,
    case
      when b.rainy and b.smoggy then 'Rain and poor air for vs ' || b.opponent
      when b.rainy then 'Rain likely for vs ' || b.opponent
      else 'Poor air for vs ' || b.opponent
    end,
    concat_ws(
      ' · ',
      case when b.rainy then b.rain_chance || '% chance of rain at kick-off' end,
      case when b.smoggy then
        'AQI ' || b.aqi
          || coalesce(' (mostly ' || case b.aqi_pollutant
               when 'pm25' then 'PM2.5'
               when 'pm10' then 'PM10'
               when 'o3' then 'ozone'
               when 'no2' then 'NO₂'
               when 'so2' then 'SO₂'
               when 'co' then 'CO'
             end || ')', '')
          || ' near the venue'
      end
    ) || '. Kick-off ' || public.push_time_label(b.kickoff_at, b.timezone) || '.',
    '/match',
    false
  from bad b
  join public.match_rsvps r on r.match_id = b.id and r.status in ('yes', 'maybe');
$$;

revoke execute on function public.due_weather_push_notifications() from public, anon, authenticated;

-- Same as 061, plus the weather alerts.
create or replace function public.claim_push_notifications()
returns table (profile_id uuid, title text, body text, route text, web_only boolean)
language sql
volatile
security definer
set search_path = public
as $$
  with every_due as (
    select * from public.due_push_notifications()
    union all
    select * from public.due_squad_push_notifications()
    union all
    select * from public.due_match_comment_push_notifications()
    union all
    select * from public.due_rating_push_notifications()
    union all
    select * from public.due_mention_push_notifications()
    union all
    select * from public.due_member_removed_push_notifications()
    union all
    select * from public.due_match_question_push_notifications()
    union all
    select * from public.due_share_push_notifications()
    union all
    select * from public.due_group_invite_push_notifications()
    union all
    select * from public.due_buddy_push_notifications()
    union all
    select * from public.due_weather_push_notifications()
  ),
  due as (
    select
      d.key,
      d.profile_id,
      d.title,
      public.render_mentions(d.body) as body,
      d.route,
      d.web_only
    from every_due d
    -- Mentioned in a comment: the mention push, not the comment one too.
    where split_part(d.key, ':', 1) like '%\_mention'
      or not exists (
        select 1 from every_due mention
        where split_part(mention.key, ':', 1) like '%\_mention'
          and split_part(mention.key, ':', 3) = split_part(d.key, ':', 3)
          and mention.profile_id = d.profile_id
      )
  ),
  claimed as (
    insert into public.push_log (key)
    select key from due
    on conflict (key) do nothing
    returning key
  ),
  filed as (
    insert into public.notifications (
      key, profile_id, kind, match_id, expense_id, team_id, trip_id, title, body
    )
    select
      due.key,
      due.profile_id,
      split_part(due.key, ':', 1),
      m.id,
      e.id,
      coalesce(m.team_id, s.team_id, e.team_id, tr.team_id, pp.team_id, g.id),
      coalesce(tr.id, e.trip_id, s.trip_id, pp.trip_id),
      due.title,
      due.body
    from due
    join claimed on claimed.key = due.key
    left join public.matches m
      on m.id::text = split_part(due.key, ':', 2)
    left join public.settlements s
      on s.id::text = split_part(due.key, ':', 2)
    left join public.expenses e
      on e.id::text = split_part(due.key, ':', 2)
    left join public.trips tr
      on tr.id::text = split_part(due.key, ':', 2)
    left join public.payment_promises pp
      on pp.id::text = split_part(due.key, ':', 2)
    left join public.teams g
      on g.id::text = split_part(due.key, ':', 2)
    on conflict (key) do nothing
    returning id, key
  )
  select
    due.profile_id,
    due.title,
    due.body,
    coalesce('/notifications/' || filed.id, due.route),
    due.web_only
  from due
  join claimed on claimed.key = due.key
  left join filed on filed.key = due.key;
$$;

revoke execute on function public.claim_push_notifications() from public, anon, authenticated;
grant execute on function public.claim_push_notifications() to service_role;
