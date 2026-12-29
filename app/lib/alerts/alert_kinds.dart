import 'package:material_ui/material_ui.dart';

import '../core/api.dart';

enum AlertUrgency { now, soon, info }

/// What an alert is about, in a few words.
(String, IconData, AlertUrgency) describeAlert(String kind) => switch (kind) {
  'double_sale' => ('Sold twice', Icons.priority_high, AlertUrgency.now),
  'delist_failed' => ("Couldn't take a listing down", Icons.error_outline, AlertUrgency.now),
  'manual_delist' => ('Take this listing down yourself', Icons.back_hand_outlined, AlertUrgency.now),
  'listing_for_sold_item' => ('A sold item is still listed', Icons.error_outline, AlertUrgency.now),
  'auth_required' => ('Sign in to a marketplace again', Icons.key_outlined, AlertUrgency.soon),
  'checkpoint' => ('A marketplace needs your attention', Icons.gpp_maybe_outlined, AlertUrgency.soon),
  'posting_setup' => ('Finish the marketplace settings', Icons.tune, AlertUrgency.soon),
  'post_failed' => ("Couldn't list an item", Icons.error_outline, AlertUrgency.soon),
  'renew_failed' => ("Couldn't renew listings", Icons.autorenew, AlertUrgency.info),
  'unmatched_sale' => ("A sale OpenVend can't place", Icons.help_outline, AlertUrgency.soon),
  'sale_cancelled' => ('Order cancelled', Icons.undo, AlertUrgency.soon),
  'import_review' => ('Listings to review', Icons.rule, AlertUrgency.info),
  'push_failed' => ("Notifications aren't arriving", Icons.notifications_off_outlined, AlertUrgency.soon),
  'job_failed' => ('A task failed', Icons.error_outline, AlertUrgency.info),
  _ => ('Notice', Icons.info_outline, AlertUrgency.info),
};

/// Where to do something about it: what the button says, and the page.
(String, String)? alertDestination(Alert alert) => switch (alert.kind) {
  'import_review' => ('Review listings', '/review'),
  'unmatched_sale' when alert.listingId != null => ('Review listings', '/review'),
  'auth_required' || 'checkpoint' => ('Go to marketplaces', '/marketplaces'),
  'push_failed' => ('Open notifications', '/notifications'),
  'posting_setup' when alert.accountId != null => ('Open settings', '/marketplaces/${alert.accountId}'),
  _ when alert.itemId != null => ('Open item', '/items/${alert.itemId}'),
  'job_failed' => ('See activity', '/activity'),
  _ => null,
};
