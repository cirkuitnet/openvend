import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../marketplaces/details.dart';
import '../marketplaces/option_search.dart';
import '../marketplaces/special.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/market_logo.dart';
import '../widgets/money_field.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';

/// Where an item is for sale and at what price, while someone edits it.
class MarketplaceChoices {
  MarketplaceChoices(this.item);

  /// Null for an item being added.
  final ItemDetail? item;
  final List<_Choice> _all = [];

  /// Prices per marketplace are open for editing.
  bool _separate = false;

  /// Titles and descriptions per marketplace are open for editing.
  bool _ownTexts = false;

  void _load(List<Account> accounts) {
    if (_all.isNotEmpty) return;
    for (final a in accounts) {
      final saved = item?.marketplaces.where((m) => m.accountId == a.id).firstOrNull;
      // No switch for an account OpenVend can't list on.
      if (!a.posting.canList && saved == null) continue;
      _all.add(_Choice(a, saved, item == null ? a.posting.onForNewItems : saved?.enabled ?? false));
    }
    _separate = _all.any((c) => c.saved?.ownPriceCents != null);
    _ownTexts = _all.any((c) => c.saved?.ownTitle != null || c.saved?.ownDescription != null);
  }

  /// A new item says yes or no to every marketplace; an edited one only sends what changed.
  List<MarketplaceChoice> toSave() => [
    for (final c in _all)
      if (item == null || c.changed)
        MarketplaceChoice(
          accountId: c.account.id,
          enabled: c.enabled,
          priceCents: (value: parseCents(c.price.text)),
          title: item == null && c.ownTitle == null ? null : (value: c.ownTitle),
          description: item == null && c.ownDescription == null ? null : (value: c.ownDescription),
          details: c.answers?.details,
        ),
  ];

  void dispose() {
    for (final c in _all) {
      c.price.dispose();
      c.title.dispose();
      c.description.dispose();
    }
  }
}

class _Choice {
  _Choice(this.account, this.saved, this.enabled);
  final Account account;
  final ItemMarketplace? saved;
  bool enabled;
  late final price = TextEditingController(text: centsToInput(saved?.ownPriceCents));

  late final title = TextEditingController(text: saved?.ownTitle);
  late final description = TextEditingController(text: saved?.ownDescription);

  /// What the marketplace asked, answered since the form opened.
  ListingAnswers? answers;

  PostingDetailsInput? get details =>
      answers?.details ??
      switch (saved?.details.toJson()) {
        final json? when json.isNotEmpty => PostingDetailsInput.fromJson(json),
        _ => null,
      };

  /// What the AI wrote. Where a field still holds it, a new suggestion may replace it.
  final Map<TextEditingController, String> written = {};

  String? get ownTitle => _orNull(title);
  String? get ownDescription => _orNull(description);
  String? _orNull(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();

  bool get listed => saved?.state == ItemMarketplaceState.listed;
  bool get changed =>
      enabled != saved?.enabled ||
      answers != null ||
      parseCents(price.text) != saved?.ownPriceCents ||
      ownTitle != saved?.ownTitle ||
      ownDescription != saved?.ownDescription;

  void suggest(TextEditingController field, String text) {
    if (text.isEmpty || (field.text.trim().isNotEmpty && field.text != written[field])) return;
    field.text = text;
    written[field] = text;
  }
}

/// One switch per marketplace with what the item costs there. Everything follows the one price,
/// title and description of the item, until someone asks for different ones on a marketplace.
class MarketplaceChoicesCard extends ConsumerStatefulWidget {
  const MarketplaceChoicesCard({
    super.key,
    required this.choices,
    required this.price,
    required this.currency,
    required this.title,
    required this.description,
    required this.brand,
    required this.size,
    required this.condition,
    required this.category,
    required this.onEdited,
  });
  final MarketplaceChoices choices;
  final TextEditingController price;
  final String currency;
  final TextEditingController title;
  final TextEditingController description;
  final TextEditingController brand;
  final TextEditingController size;
  final TextEditingController condition;
  final TextEditingController category;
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

  Future<void> _dropTexts() async {
    final typed = _choices._all.any(
      (c) => !c.listed && [c.title, c.description].any((f) => f.text.trim().isNotEmpty && f.text != c.written[f]),
    );
    if (typed &&
        !await confirm(
          context,
          title: 'Use the same text everywhere?',
          message: 'What you wrote for each marketplace is removed.',
          action: 'Use the same text',
        )) {
      return;
    }
    if (!mounted) return;
    _edit(() {
      _choices._ownTexts = false;
      for (final c in _choices._all) {
        if (c.listed) continue;
        c.title.clear();
        c.description.clear();
      }
    });
  }

  /// Marketplaces whose listing can still be written.
  Iterable<_Choice> get _open => _choices._all.where((c) => c.enabled && !c.listed);

  Future<void> _suggestTexts() async {
    if (widget.title.text.trim().isEmpty) throw const UserError('Enter a title for the item first.');
    String? known(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();
    final found = await ref
        .read(apiProvider)
        .ai
        .adaptText(
          body: AdaptTextRequest(
            title: widget.title.text.trim(),
            description: widget.description.text.trim(),
            brand: known(widget.brand),
            size: known(widget.size),
            condition: known(widget.condition),
            category: known(widget.category),
            marketplaces: {for (final c in _open) c.account.marketplace}.toList(),
          ),
        );
    if (!mounted) return;
    _edit(() {
      for (final c in _open) {
        final text = found.texts.where((t) => t.marketplace == c.account.marketplace).firstOrNull;
        if (text == null) continue;
        c
          ..suggest(c.title, text.title)
          ..suggest(c.description, text.description);
      }
    });
    if (found.texts.isEmpty) showMessage(context, 'The AI had no suggestions.');
  }

  Future<void> _details(_Choice c) async {
    String? known(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();
    final title = c.ownTitle ?? known(widget.title);
    if (title == null) return showMessage(context, 'Enter a title for the item first.');
    final id = c.account.marketplace;
    final ask = specialMarketplaces[id]?.askDetails ?? showListingDetails;
    final answers = await ask(context, id, (
      id: _choices.item?.id,
      title: title,
      description: c.ownDescription ?? known(widget.description),
      brand: known(widget.brand),
      size: known(widget.size),
      condition: known(widget.condition),
      category: known(widget.category),
    ), c.details);
    if (answers != null && mounted) _edit(() => c.answers = answers);
  }

  @override
  Widget build(BuildContext context) {
    final accounts = ref.watch(accountsProvider).value;
    if (accounts == null || accounts.isEmpty) return const SizedBox.shrink();
    _choices._load(accounts);
    final canSeparate = _open.isNotEmpty;
    final canSuggest = ref.watch(aiFeaturesProvider).value?.adapt ?? false;
    final markets = ref.watch(marketsProvider);
    return Card(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
            child: Semantics(header: true, child: Text('Sell on', style: context.text.titleSmall)),
          ),
          if (canSeparate && _choices._ownTexts && canSuggest)
            Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 16, 0),
                child: AsyncButton(
                  label: 'Suggest text for each marketplace',
                  icon: Icons.auto_awesome_outlined,
                  kind: ButtonKind.text,
                  onPressed: _suggestTexts,
                ),
              ),
            ),
          // The prices follow what is typed above.
          ListenableBuilder(
            listenable: Listenable.merge([
              widget.price,
              widget.title,
              for (final c in _choices._all) ...[c.price, c.title],
            ]),
            builder: (context, _) => Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [for (final c in _choices._all) _row(accounts, c, markets)],
            ),
          ),
          if (canSeparate)
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 0, 16, 0),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  TextButton.icon(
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
                  TextButton.icon(
                    icon: Icon(_choices._ownTexts ? Icons.link : Icons.edit_note, size: 18),
                    label: Text(
                      _choices._ownTexts ? 'Use the same text again' : 'Write different text per marketplace',
                    ),
                    onPressed: _choices._ownTexts ? _dropTexts : () => setState(() => _choices._ownTexts = true),
                  ),
                ],
              ),
            ),
          const SizedBox(height: 12),
        ],
      ),
    );
  }

  Widget _row(List<Account> accounts, _Choice c, Markets markets) {
    final marketplace = markets.name(c.account.marketplace);
    final market = markets[c.account.marketplace];
    final titleMax = market?.titleMax;
    final asks = market?.asks;
    final name = markets.account(
      accounts,
      id: c.account.id,
      marketplace: c.account.marketplace,
      label: c.account.label,
    );
    if (c.listed) {
      final live = _choices.item!.listings.where((l) => l.accountId == c.account.id && isLive(l.status)).firstOrNull;
      return ListTile(
        horizontalTitleGap: 12,
        leading: MarketLogo(c.account.marketplace),
        title: TipTitle(name, "Changes here don't reach a listing that is already up."),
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
    final cents = markets.price(c.account.marketplace, own ?? standard);
    final rounded = cents != (own ?? standard);
    final how = markup == 0 ? null : '${percent(markup.abs())}% ${markup > 0 ? 'above' : 'below'} your price';
    final note = switch (c.saved?.state) {
      ItemMarketplaceState.wasListed => 'Was listed here before',
      ItemMarketplaceState.inReview => 'It may be there already. Check it under Review first.',
      ItemMarketplaceState.failed => "Couldn't be listed: ${c.saved?.error}",
      ItemMarketplaceState.copying => 'Its description and photos are still being copied',
      _ when rounded => 'Rounded, because $marketplace has no cents',
      _ => own != null ? 'Its own price' : how,
    };
    final length = widget.title.text.trim().length;
    // One written for here is checked in its own field.
    final tooLong = c.enabled && titleMax != null && length > titleMax && c.ownTitle == null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        MergeSemantics(
          child: ListTile(
            horizontalTitleGap: 12,
            leading: MarketLogo(c.account.marketplace),
            title: TipTitle(
              name,
              c.enabled && c.saved?.state == ItemMarketplaceState.wasListed
                  ? "OpenVend doesn't put a listing that ended back up by itself."
                  : null,
            ),
            subtitle: !c.enabled || (note == null && !tooLong)
                ? null
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (note != null) Text(note),
                      if (tooLong)
                        Text(
                          'The title is too long here: $length of $titleMax characters',
                          style: TextStyle(color: context.colors.error),
                        ),
                    ],
                  ),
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
        if (c.enabled && asks != null && c.account.posting.canList)
          ListTile(
            // In line with the name above.
            contentPadding: const EdgeInsets.only(left: 56, right: 24),
            title: TipTitle('$marketplace details', asks),
            subtitle: switch ((c.answers?.missing, c.details?.categoryName)) {
              (final missing?, _) when missing.isNotEmpty => Text(
                '$marketplace still needs ${missing.join(', ')}',
                style: TextStyle(color: context.colors.error),
              ),
              (_, final category?) => Text(categoryLeaf(category)),
              _ => null,
            },
            trailing: const Icon(Icons.chevron_right),
            onTap: () => _details(c),
          ),
        if (c.enabled && _choices._separate)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
            child: MoneyField(
              c.price,
              'Price on $name',
              currency: widget.currency,
              // Left empty, it costs what the row above says.
              hint: standard == null ? null : centsToInput(standard),
            ),
          ),
        if (c.enabled && _choices._ownTexts)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
            child: Column(
              spacing: 14,
              children: [
                Field(
                  c.title,
                  'Title on $name',
                  help:
                      'Left empty, it is the title of the item.${titleMax == null ? '' : ' At most $titleMax characters.'}',
                  capitalization: TextCapitalization.sentences,
                  validator: (v) =>
                      titleMax != null && v.length > titleMax ? 'Too long: ${v.length} of $titleMax characters' : null,
                ),
                Field(
                  c.description,
                  'Description on $name',
                  help: 'Left empty, it is the description of the item.',
                  lines: 3,
                  capitalization: TextCapitalization.sentences,
                ),
              ],
            ),
          ),
      ],
    );
  }
}
