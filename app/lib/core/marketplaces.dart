import 'dart:math' show max;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api.dart';
import 'data.dart';

/// The marketplaces as the server describes them. Everything the app says about one comes from
/// here, so a new one needs nothing in the app.
class Markets {
  const Markets(this.all, {this.loading = false});
  final List<Marketplace> all;
  final bool loading;

  Marketplace? operator [](String? id) => all.where((m) => m.id == id).firstOrNull;

  /// "Facebook". For null, a sale made somewhere else.
  String name(String? id) => id == null
      ? 'Elsewhere'
      : this[id]?.name ?? (loading || id.isEmpty ? '' : '${id[0].toUpperCase()}${id.substring(1)}');

  /// What an account is called on screen: its marketplace, or its own name when there are more there.
  String account(Iterable<Account> all, {required String id, required String marketplace, required String label}) =>
      all.any((a) => a.marketplace == marketplace && a.id != id) ? label : name(marketplace);

  /// "Facebook · Sam": an account anywhere it could be any marketplace.
  String fullAccount(String marketplace, String label) {
    final market = name(marketplace);
    return label.toLowerCase().contains(market.toLowerCase()) ? label : '$market · $label';
  }

  /// What a price comes to on a marketplace, rounded like the server does.
  int? price(String id, int? cents) {
    final market = this[id];
    if (cents == null || cents == 0 || market == null) return cents;
    return max(market.minPriceCents ?? 0, market.wholePrices ? (cents / 100).round() * 100 : cents);
  }
}

final marketsProvider = Provider<Markets>((ref) {
  final found = ref.watch(marketplacesProvider);
  return Markets(found.value ?? const [], loading: found.isLoading && !found.hasValue);
});
