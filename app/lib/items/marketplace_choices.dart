import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/money_field.dart';
import '../widgets/stickers.dart';

/// Where an item is for sale and at what price, while someone edits it.
class MarketplaceChoices {
  MarketplaceChoices(this.item);

  /// Null for an item being added.
  final ItemDetail? item;
  final List<_Choice> _all = [];

  /// Prices per marketplace are open for editing.
  bool _separate = false;

  void _load(List<Account> accounts) {
    if (_all.isNotEmpty) return;
    for (final a in accounts) {
      final saved = item?.marketplaces.where((m) => m.accountId == a.id).firstOrNull;
      _all.add(_Choice(a, saved, item == null ? a.posting.onForNewItems : saved?.enabled ?? false));
    }
    _separate = _all.any((c) => c.saved?.ownPriceCents != null);
  }

  /// A new item says yes or no to every marketplace; an edited one only sends what changed.
  List<MarketplaceChoice> toSave() => [
    for (final c in _all)
      if (item == null || c.changed)
        MarketplaceChoice(accountId: c.account.id, enabled: c.enabled, priceCents: (value: parseCents(c.price.text))),
  ];

  void dispose() {
    for (final c in _all) {
      c.price.dispose();
    }
  }
}

class _Choice {
  _Choice(this.account, this.saved, this.enabled);
  final Account account;
  final ItemMarketplace? saved;
  bool enabled;
  late final price = TextEditingController(text: centsToInput(saved?.ownPriceCents));

  bool get listed => saved?.state == ItemMarketplaceState.listed;
  bool get changed => enabled != saved?.enabled || parseCents(price.text) != saved?.ownPriceCents;
}

/// One switch per marketplace with what the item costs there. Everything follows the one price
/// above it, until someone asks for a different price on a marketplace.
class MarketplaceChoicesCard extends ConsumerStatefulWidget {
  const MarketplaceChoicesCard({
    super.key,
    required this.choices,
    required this.price,
    required this.currency,
    required this.onEdited,
  });
  final MarketplaceChoices choices;
  final TextEditingController price;
  final String currency;
  final VoidCallback onEdited;

  @override
  ConsumerState<MarketplaceChoicesCard> createState() => _MarketplaceChoicesCardState();
}

class _MarketplaceChoicesCardState extends ConsumerState<MarketplaceChoicesCard> {
  MarketplaceChoices get _choices => widget.choices;

  void _edit(VoidCallback change) {
    setState(change);
    widget.onEdited();
  }

  @override
  Widget build(BuildContext context) {
    final accounts = ref.watch(accountsProvider).value;
    if (accounts == null || accounts.isEmpty) return const SizedBox.shrink();
    _choices._load(accounts);
    final marketplaces = ref.watch(marketplacesProvider).value;
    final unable = marketplaces == null
        ? const <String>{}
        : {
            for (final c in _choices._all)
              if (c.enabled &&
                  !c.listed &&
                  !canPost(marketplaces.where((m) => m.id == c.account.marketplace).firstOrNull))
                marketplaceName(c.account.marketplace),
          };
    final canSeparate = _choices._all.any((c) => c.enabled && !c.listed);
    return Card(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
            child: Semantics(header: true, child: Text('Sell on', style: context.text.titleSmall)),
          ),
          // The prices follow what is typed above.
          ListenableBuilder(
            listenable: Listenable.merge([widget.price, for (final c in _choices._all) c.price]),
            builder: (context, _) => Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [for (final c in _choices._all) _row(accounts, c)],
            ),
          ),
          if (canSeparate)
            Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 16, 0),
                child: TextButton.icon(
                  icon: Icon(_choices._separate ? Icons.link : Icons.sell_outlined, size: 18),
                  label: Text(
                    _choices._separate ? 'Use the same price again' : 'Set a different price per marketplace',
                  ),
                  onPressed: () => _choices._separate
                      ? _edit(() {
                          _choices._separate = false;
                          for (final c in _choices._all) {
                            if (!c.listed) c.price.clear();
                          }
                        })
                      : setState(() => _choices._separate = true),
                ),
              ),
            ),
          if (unable.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
              child: Text(
                "OpenVend can't list on ${unable.join(' or ')} by itself yet. It keeps your choices for when it can.",
                style: context.text.bodySmall,
              ),
            ),
          const SizedBox(height: 12),
        ],
      ),
    );
  }

  Widget _row(List<Account> accounts, _Choice c) {
    final name = accountName(accounts, id: c.account.id, marketplace: c.account.marketplace, label: c.account.label);
    if (c.listed) {
      final live = _choices.item!.listings.where((l) => l.accountId == c.account.id && isLive(l.status)).firstOrNull;
      return ListTile(
        title: Text(name),
        subtitle: const Text("Changes here don't reach a listing that is already up"),
        trailing: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 14,
          children: [
            if (live?.priceCents != null) Text(money(live!.priceCents, live.currency), style: context.text.bodyLarge),
            StatusDot(color: context.stickers.live, label: 'Live'),
          ],
        ),
      );
    }
    final markup = c.account.posting.markupPercent;
    final own = parseCents(c.price.text);
    final standard = markedUp(parseCents(widget.price.text), markup);
    final cents = own ?? standard;
    final how = markup == 0 ? null : '${percent(markup.abs())}% ${markup > 0 ? 'above' : 'below'} your price';
    final note = switch (c.saved?.state) {
      ItemMarketplaceState.wasListed => "Was listed here before. OpenVend doesn't put it back by itself.",
      ItemMarketplaceState.inReview => 'A listing there may be this item. Check it under Review first.',
      ItemMarketplaceState.failed => "Couldn't be listed: ${c.saved?.error}",
      _ => own != null ? 'Its own price' : how,
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        MergeSemantics(
          child: ListTile(
            title: Text(name),
            subtitle: c.enabled && note != null ? Text(note) : null,
            onTap: () => _edit(() => c.enabled = !c.enabled),
            trailing: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: 14,
              children: [
                if (c.enabled && cents != null) Text(money(cents, widget.currency), style: context.text.bodyLarge),
                Switch(value: c.enabled, onChanged: (v) => _edit(() => c.enabled = v)),
              ],
            ),
          ),
        ),
        if (c.enabled && _choices._separate)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
            child: MoneyField(
              c.price,
              'Price on $name',
              currency: widget.currency,
              help: standard == null
                  ? 'Leave empty to use the price above'
                  : 'Leave empty for ${money(standard, widget.currency)}${how == null ? '' : ', $how'}',
            ),
          ),
      ],
    );
  }
}
