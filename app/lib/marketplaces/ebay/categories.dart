import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';

/// eBay's best categories for some words, by their full names.
Future<List<ListingOption>> findEbayCategory(BuildContext context, String words) async => [
  for (final c in await _find(context, words))
    // A bare number comes back as it is, known to eBay or not.
    if (c.path.isNotEmpty) _option(c),
];

/// Also takes a category number. Only for where eBay is asked about it next.
Future<List<ListingOption>> findEbayCategoryOrNumber(BuildContext context, String words) async =>
    (await _find(context, words)).map(_option).toList();

Future<List<EbayCategory>> _find(BuildContext context, String words) =>
    ProviderScope.containerOf(context, listen: false).read(apiProvider).ebay.findEbayCategories(q: words);

ListingOption _option(EbayCategory c) =>
    ListingOption(id: c.id, name: [if (c.path.isNotEmpty) c.path, c.name].join(' > '));
