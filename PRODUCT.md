# Product

<!-- impeccable:product-schema 1 -->

> Drafted by Claude on 2026-12-14 from the repository, the README and decisions the owner made in earlier work on this system. Lines marked **(inferred)** still need the owner's confirmation.

## Platform

web (installable PWA, used mostly on staff phones; admin pages also used on desktop)

## Users

- **Store employees** (six at launch: عبدالله، باسم، منذر، صفوان، علي، عبدالملك) of WAREEF FASHION, a Saudi online store for evening dresses. On their own phone, at the store, several times a day: punch in and out, request leave or a short exit, record the daily numbers their role allows, open tickets, read decisions, see their payslip and issue their work ID card.
- **Supervisors**: the same app with the day board, attendance, leave, tickets, performance and reports, but no payroll, deductions, loans, settings or employee records.
- **The owner/manager (admin)**: on phone and desktop, reviews the day, approves requests and deductions, closes the month, runs payroll and HR files, and configures schedules, permissions and notifications.

## Product Purpose

«وريف · نظام فريق العمل» is the store's internal staff system. It replaces paper and chat with one record of attendance, permissions, deductions and payroll, daily operations numbers per employee, and official decisions, so the owner can run the team fairly and see the day at a glance. Success: every punch and every riyal of deduction is traceable and explainable to the employee, and the owner spends minutes, not hours, on the daily review and the month close.

## Positioning

Built around how WAREEF's store actually works: Saudi Arabic, RTL first, the store's own shifts (two periods, Friday afternoon), its own order channels (سلة، تابي، تمارا، مدفوع، ماي اس باي) and per-person operations duties, WhatsApp as the notification channel, and a pay period the owner set (from the 28th to the 27th).

## Operating Context

- Employees use it on Android and iPhone, installed to the home screen, often one-handed, standing in the store; punches need location/network and a selfie.
- The owner reviews on the phone through the day and on desktop for payroll, reports and HR.
- Notifications arrive by Web Push and WhatsApp (linked by QR). Daily and monthly reports and payslips are PDFs.
- Deployed on Railway from `main`; data in SQLite on a `/data` volume.

## Capabilities and Constraints

- Attendance with anti-tamper (server time, device id, store network/location, selfie); lateness, early leave, exits and absence calculated per period.
- Deductions: lateness, early leave, exits and unauthorized exits ×3 (setting `deduction_multiplier`); absence not multiplied; manual amounts not multiplied. On month close they are applied automatically and shown on the payslip.
- Leave stays manual (manager records it, or employee requests and it is approved). No automatic annual-leave balance (owner decision).
- HR: documents and expiry, overtime, end of service, custody, discipline, calendar, roster. Work ID card in two models the employee chooses, with a QR verification page.
- Plain JavaScript, no build step, Node 22.13+, built-in SQLite. Keep it that way unless the owner agrees otherwise.
- Terminology is Saudi Arabic as used in the UI (بصمة، فسح، نواقص، مسيّر الرواتب، إقفال الشهر).

## Brand Commitments

- Name: «وريف · نظام فريق العمل», part of WAREEF FASHION. Brand slogan: «وريف فخامة تليق بك».
- **Owner decision 2026-11-28:** the staff system keeps its CURRENT iridescent «foil» colours on the off-white base, with a «بصمة وريف» (WAREEF signature) touch. A redesign in the store's black/white/gold palette was shown and rejected for this system. Do not replace the colour system without the owner asking.
- WAREEF logo and symbol assets are in `public/img/`.
- Arabic UI is RTL; Arabic copy is Saudi, short and respectful.

## Evidence on Hand

- Real staff names and roles are in the seed data and README. No testimonials, metrics or benchmarks exist; do not invent them.

## Product Principles

1. Fair and explainable: every number an employee sees (lateness, deduction, net pay) can be traced to its cause.
2. Fast on the phone: the daily actions (punch, request, record numbers) take seconds, one-handed.
3. The owner decides: the system suggests and records; approvals and money changes stay with the manager.
4. One change at a time: the owner tests live after each change before the next.

## Accessibility & Inclusion

- Arabic RTL first, with readable sizes on small phones and clear contrast in bright store light **(inferred)**.
