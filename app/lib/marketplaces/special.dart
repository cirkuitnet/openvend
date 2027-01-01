import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import 'details.dart';
import 'ebay/categories.dart';
import 'ebay/connect.dart';
import 'ebay/details.dart';
import 'ebay/policies.dart';
import 'mercari/shipping.dart';
import 'option_search.dart';

/// Settings only one marketplace has. They sit between the others on its settings page and are
/// saved with them.
abstract interface class ExtraSettings {
  /// Someone just switched listing on, so these are needed now.
  void expect();
  Widget build(VoidCallback onEdited);

  /// What to add to the account's settings. Null: nothing.
  Map<String, Object?>? toSave();
  void dispose();
}

/// What a marketplace does in its own way. Leave out what the app can do by itself.
class SpecialMarketplace {
  const SpecialMarketplace({this.connect, this.askDetails, this.settings, this.findCategories});

  /// Connect an account, or sign in to [account] again. For marketplaces with OAuth.
  final Future<void> Function(BuildContext context, WidgetRef ref, {Account? account})? connect;

  /// Instead of a form with the fields the server names.
  final AskDetails? askDetails;
  final ExtraSettings Function(Account account)? settings;

  /// Where there are too many categories to send along with the question.
  final FindOptions? findCategories;
}

/// The only place in the app that knows marketplaces by name.
const specialMarketplaces = {
  'ebay': SpecialMarketplace(
    connect: showEbayConnect,
    askDetails: showEbayDetails,
    settings: EbayPolicySettings.new,
    findCategories: findEbayCategory,
  ),
  'mercari': SpecialMarketplace(settings: MercariShippingSettings.new),
};

/// How to look for more answers to [field] than it came with. Null: those are all.
FindOptions? finderFor(String? marketplace, ListingField field) =>
    field.id == 'category' ? specialMarketplaces[marketplace]?.findCategories : null;
