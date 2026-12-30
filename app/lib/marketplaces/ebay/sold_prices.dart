import 'package:flutter/foundation.dart' show TargetPlatform, defaultTargetPlatform;
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../widgets/states.dart';

/// More words than this and eBay, which wants all of them in a listing, finds next to nothing.
const _maxTitleWords = 8;

/// Words, without what means something else in an eBay search: quotes, brackets, a minus in front.
final _word = RegExp(r"[\p{L}\p{M}\p{N}]+(?:['.&/-][\p{L}\p{M}\p{N}]+)*", unicode: true);

/// Say nothing about what the item is.
const _filler = {'a', 'an', 'and', 'for', 'in', 'of', 'or', 'the', 'with', 'size'};

/// Where a size goes on in another system: "US 10.5 / EU 44", "M (8-10)", "10, wide". Not "7 1/2".
final _otherSize = RegExp(r'\s[/(]|,');
const _noBrand = {'unbranded', 'no brand', 'generic', 'none', 'unknown', 'n/a'};
const _noSize = {'one size', 'one size fits all', 'os', 'none', 'unknown', 'n/a'};

/// eBay's own search for items like this one that were sold. Null without a title.
///
/// Only a link for a person to look at: eBay's API license doesn't allow using what it shows to
/// suggest prices, so nothing here reads the results.
Uri? soldPricesUrl({required String title, String brand = '', String size = ''}) {
  final seen = <String>{};
  List<String> words(String text) => [
    for (final match in _word.allMatches(text.replaceAll('’', "'")))
      if (match[0]! case final word when !_filler.contains(word.toLowerCase()) && seen.add(word.toLowerCase())) word,
  ];
  String known(String text, Set<String> nothing) => nothing.contains(text.trim().toLowerCase()) ? '' : text;

  final search = [...words(known(brand, _noBrand))];
  final titleWords = words(title);
  if (title.trim().isEmpty || (titleWords.isEmpty && search.isEmpty)) return null;
  search.addAll(titleWords.take(_maxTitleWords));
  // A size the title had, but too far back to be used, still counts.
  seen
    ..clear()
    ..addAll(search.map((w) => w.toLowerCase()));
  search.addAll(words(known(size, _noSize).split(_otherSize).first));
  return Uri.https('www.ebay.com', '/sch/i.html', {'_nkw': search.join(' '), 'LH_Sold': '1', 'LH_Complete': '1'});
}

/// Under a price: what similar items went for, on eBay itself.
class SoldPricesButton extends StatelessWidget {
  const SoldPricesButton({super.key, required this.title, required this.brand, required this.size});
  final TextEditingController title;
  final TextEditingController brand;
  final TextEditingController size;

  Future<void> _open(BuildContext context) async {
    final url = soldPricesUrl(title: title.text, brand: brand.text, size: size.text);
    if (url == null) return showMessage(context, 'Enter a title for the item first.');
    // Over the app on phones: a half-filled form stays open, and the eBay app, which could drop
    // the filter for sold items, doesn't take the link.
    var opened = false;
    try {
      // On an iPhone, false only means that someone closed it before the page was there.
      opened = await launchUrl(url, mode: LaunchMode.inAppBrowserView) || defaultTargetPlatform == TargetPlatform.iOS;
    } catch (_) {}
    if (!opened && context.mounted) showMessage(context, "Couldn't open eBay.");
  }

  @override
  Widget build(BuildContext context) => TextButton.icon(
    icon: const Icon(Icons.open_in_new, size: 18),
    label: const Text('See sold prices on eBay'),
    onPressed: () => _open(context),
  );
}
