import 'dart:math' show max;

import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart' show DateUtils;

import 'api.dart';

/// What a price is in until someone says otherwise.
const defaultCurrency = 'USD';

String money(int? cents, String? currency) => cents == null
    ? 'No price'
    : NumberFormat.simpleCurrency(
        name: currency ?? defaultCurrency,
        decimalDigits: cents % 100 == 0 ? 0 : 2,
      ).format(cents / 100);

/// "12", "12.5", "$1,250.00" to cents. Null when it isn't an amount.
int? parseCents(String text) {
  final cleaned = text.replaceAll(RegExp(r'[^0-9.\-]'), '');
  final value = double.tryParse(cleaned);
  if (value == null || value < 0) return null;
  return (value * 100).round();
}

/// 125000 to "1,250.00".
String centsToInput(int? cents) => cents == null ? '' : NumberFormat('#,##0.00', 'en_US').format(cents / 100);

/// "$" for USD. The code itself when the currency has no symbol of its own.
String currencySymbol(String currency) => NumberFormat.simpleCurrency(name: currency).currencySymbol;

String shortDate(DateTime d) {
  final local = d.toLocal();
  return local.year == DateTime.now().year ? DateFormat.MMMd().format(local) : DateFormat.yMMMd().format(local);
}

String dateTime(DateTime d) => DateFormat.MMMd().add_jm().format(d.toLocal());

/// "9:00 AM", with the date when that isn't today.
String timeOrDay(DateTime d) =>
    DateUtils.isSameDay(d.toLocal(), DateTime.now()) ? DateFormat.jm().format(d.toLocal()) : dateTime(d);

/// "today", "tomorrow", "around Jan 4".
String dayFromNow(DateTime d) {
  final day = DateUtils.dateOnly(d.toLocal());
  final days = DateUtils.dateOnly(DateTime.now()).difference(day).inHours;
  if (days >= 0) return 'today';
  return -days <= 25 ? 'tomorrow' : 'around ${shortDate(d)}';
}

String ago(DateTime d) {
  final diff = DateTime.now().difference(d);
  if (diff.inSeconds < 45) return 'just now';
  if (diff.inMinutes < 60) return '${diff.inMinutes < 1 ? 1 : diff.inMinutes} min ago';
  if (diff.inHours < 24) return '${diff.inHours} h ago';
  if (diff.inDays < 7) return diff.inDays == 1 ? 'yesterday' : '${diff.inDays} days ago';
  return shortDate(d);
}

String plural(int n, String one, [String? many]) =>
    '${NumberFormat.decimalPattern().format(n)} ${n == 1 ? one : many ?? '${one}s'}';

/// [base], or "[base] 2", "[base] 3"... when it is taken.
String uniqueName(String base, Iterable<String> taken) {
  final used = {for (final t in taken) t.toLowerCase()};
  for (var n = 1; ; n++) {
    final name = n == 1 ? base : '$base $n';
    if (!used.contains(name.toLowerCase())) return name;
  }
}

String marketplaceName(String? id) => switch (id) {
  'ebay' => 'eBay',
  'facebook' => 'Facebook',
  null => 'Elsewhere',
  _ => '${id[0].toUpperCase()}${id.substring(1)}',
};

/// What an account is called on screen: its marketplace, or its own name when there are more there.
String accountName(Iterable<Account> all, {required String id, required String marketplace, required String label}) =>
    all.any((a) => a.marketplace == marketplace && a.id != id) ? label : marketplaceName(marketplace);

/// A price plus a markup, rounded like the server does.
int? markedUp(int? cents, num percent) => cents == null ? null : (cents * (100 + percent) / 100).round();

/// What a price comes to on a marketplace. Facebook has no cents. Rounded like the server does.
int? priceThere(String marketplace, int? cents) =>
    cents == null || cents == 0 || marketplace != 'facebook' ? cents : max(100, (cents / 100).round() * 100);

/// "10", "12.5"
String percent(num n) => n == n.roundToDouble() ? '${n.round()}' : '$n';

String itemStatusLabel(ItemStatus s) => switch (s) {
  ItemStatus.draft => 'Draft',
  ItemStatus.active => 'For sale',
  ItemStatus.sold => 'Sold',
  ItemStatus.archived => 'Archived',
  _ => s.toJson(),
};

String listingStatusLabel(ListingStatus s, DateTime? delistRequestedAt) => delistRequestedAt != null
    ? 'Taking down'
    : switch (s) {
        ListingStatus.active => 'Live',
        ListingStatus.sold => 'Sold',
        ListingStatus.ended => 'Ended',
        ListingStatus.draft => 'Draft',
        _ => 'Unknown',
      };

bool isLive(ListingStatus s) => s == ListingStatus.active || s == ListingStatus.draft || s == ListingStatus.unknown;
