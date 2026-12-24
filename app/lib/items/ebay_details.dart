import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/errors.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/states.dart';

/// What the form says about an item, for a marketplace to find a category and answers from.
typedef ItemFacts = ({String title, String? brand, String? size, String? condition, String? category});

/// What someone settled on, and what the marketplace still asks for.
typedef ListingAnswers = ({PostingDetailsInput details, List<String> missing});

/// The last part of "Clothing > Women > Coats".
String categoryLeaf(String path) => path.split(' > ').last;

/// Category, condition and item specifics for one listing on eBay. Null when cancelled.
Future<ListingAnswers?> showEbayDetails(BuildContext context, ItemFacts facts, PostingDetailsInput? details) =>
    showDialog<ListingAnswers>(
      context: context,
      barrierDismissible: false,
      builder: (_) => _EbayDetailsDialog(facts, details),
    );

class _EbayDetailsDialog extends ConsumerStatefulWidget {
  const _EbayDetailsDialog(this.facts, this.details);
  final ItemFacts facts;
  final PostingDetailsInput? details;

  @override
  ConsumerState<_EbayDetailsDialog> createState() => _EbayDetailsDialogState();
}

class _EbayDetailsDialogState extends ConsumerState<_EbayDetailsDialog> {
  final _form = GlobalKey<FormState>();
  final _find = TextEditingController();
  late final _pounds = TextEditingController(text: _part((widget.details?.weightOz ?? 0) ~/ 16));
  late final _ounces = TextEditingController(text: _part((widget.details?.weightOz ?? 0) % 16));

  EbayForm? _loaded;
  String? _condition;
  Map<String, TextEditingController> _aspects = {};

  /// Categories to choose from, while someone picks another one.
  List<EbayCategory>? _found;
  bool _busy = false;
  String? _error;

  static String _part(int n) => n == 0 ? '' : '$n';

  @override
  void initState() {
    super.initState();
    _prepare(widget.details);
  }

  @override
  void dispose() {
    for (final c in [_find, _pounds, _ounces, ..._aspects.values]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _work(Future<void> Function() work) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await work();
    } catch (e) {
      if (mounted) _error = errorText(e);
    }
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _prepare(PostingDetailsInput? details) => _work(() async {
    final f = widget.facts;
    final form = await ref
        .read(apiProvider)
        .ebay
        .prepareEbayListing(
          body: PrepareEbayListingRequest(
            title: f.title,
            brand: (value: f.brand),
            size: (value: f.size),
            condition: (value: f.condition),
            category: (value: f.category),
            details: details,
          ),
        );
    if (!mounted) return;
    final old = _aspects;
    _aspects = {
      for (final a in form.aspects) a.name: TextEditingController(text: form.details.aspects?[a.name]?.join(', ')),
    };
    // Its fields are gone from the screen only after the next frame.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      for (final c in old.values) {
        c.dispose();
      }
    });
    _loaded = form;
    _condition = form.details.conditionId;
    _found = form.details.categoryId == null ? const [] : null;
  });

  Future<void> _search([String? text]) => _work(() async {
    final found = await ref.read(apiProvider).ebay.findEbayCategories(q: text ?? _find.text.trim());
    if (mounted) _found = found;
  });

  void _pick(EbayCategory c) => _prepare(
    PostingDetailsInput(
      categoryId: c.id,
      categoryName: [if (c.path.isNotEmpty) c.path, c.name].join(' > '),
      conditionId: _condition,
      // Another category has other questions, but keep the answers they share.
      aspects: {
        for (final MapEntry(:key, :value) in _answers.entries)
          if (value.isNotEmpty) key: value,
      },
    ),
  );

  List<String> _values(EbayAspect a) {
    final text = _aspects[a.name]!.text.trim();
    if (text.isEmpty) return const [];
    // One value may well have a comma in it, and so may one from the list.
    if (!a.multiple || a.values.contains(text)) return [text];
    return [
      for (final v in text.split(','))
        if (v.trim().isNotEmpty) v.trim(),
    ];
  }

  /// Every field, empty ones too: that keeps a suggestion someone removed from coming back.
  Map<String, List<String>> get _answers => {
    for (final a in _loaded?.aspects ?? const <EbayAspect>[]) a.name: _values(a),
  };

  void _done() {
    if (!_form.currentState!.validate()) return;
    final form = _loaded!;
    final suggested = {...?form.details.aspects?.keys, ...?widget.details?.aspects?.keys};
    final weight = (int.tryParse(_pounds.text.trim()) ?? 0) * 16 + (int.tryParse(_ounces.text.trim()) ?? 0);
    final answers = _answers;
    Navigator.pop<ListingAnswers>(context, (
      details: PostingDetailsInput(
        categoryId: form.details.categoryId,
        categoryName: form.details.categoryName,
        conditionId: _condition,
        aspects: {
          for (final MapEntry(:key, :value) in answers.entries)
            if (value.isNotEmpty || suggested.contains(key)) key: value,
        },
        weightOz: weight == 0 ? null : weight,
      ),
      missing: [
        if (form.details.categoryId == null) 'a category',
        if (form.conditions.isNotEmpty && _condition == null) 'a condition',
        for (final a in form.aspects)
          if (a.required2 && answers[a.name]!.isEmpty) a.name,
      ],
    ));
  }

  @override
  Widget build(BuildContext context) {
    final form = _loaded;
    final asked = form?.aspects.where((a) => a.required2).toList() ?? const [];
    final others = form?.aspects.where((a) => !a.required2).toList() ?? const [];
    return AlertDialog(
      title: const Text('eBay details'),
      scrollable: true,
      content: SizedBox(
        width: 480,
        child: Form(
          key: _form,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 16,
            children: [
              if (_error != null) ErrorNote(_error!),
              if (form == null)
                _busy
                    ? const LoadingState()
                    : Align(
                        alignment: Alignment.centerLeft,
                        child: OutlinedButton(
                          onPressed: () => _prepare(widget.details),
                          child: const Text('Try again'),
                        ),
                      )
              else ...[
                if (_busy) const LinearProgressIndicator(semanticsLabel: 'Loading'),
                _category(form),
                if (form.conditions.isNotEmpty)
                  DropdownButtonFormField<String>(
                    key: ValueKey((form, 'condition')),
                    initialValue: _condition,
                    isExpanded: true,
                    decoration: const InputDecoration(labelText: 'Condition on eBay'),
                    items: [for (final c in form.conditions) DropdownMenuItem(value: c.id, child: Text(c.name))],
                    onChanged: (v) => setState(() => _condition = v),
                  ),
                for (final a in asked) _AspectField(a, _aspects[a.name]!, key: ValueKey((form, a.name))),
                if (others.isNotEmpty)
                  ExpansionTile(
                    key: ValueKey((form, 'more')),
                    title: const TipTitle(
                      'More item specifics',
                      'Not required, but buyers filter their search by them.',
                    ),
                    tilePadding: EdgeInsets.zero,
                    childrenPadding: const EdgeInsets.only(top: 8, bottom: 8),
                    maintainState: true,
                    children: [
                      for (final a in others)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 16),
                          child: _AspectField(a, _aspects[a.name]!, key: ValueKey((form, a.name))),
                        ),
                    ],
                  ),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 16,
                  children: [
                    Expanded(child: _weight(_pounds, 'Pounds', null)),
                    Expanded(
                      child: _weight(
                        _ounces,
                        'Ounces',
                        'The weight with its packaging. eBay needs it when your shipping policy charges by weight.',
                      ),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(onPressed: _busy || form == null ? null : _done, child: const Text('Done')),
      ],
    );
  }

  Widget _weight(TextEditingController c, String label, String? help) => Field(
    c,
    label,
    help: help,
    keyboard: TextInputType.number,
    validator: (v) => (int.tryParse(v) ?? -1) < 0 ? 'Enter a whole number' : null,
  );

  Widget _category(EbayForm form) {
    final path = form.details.categoryName;
    final found = _found;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 8,
      children: [
        Row(
          spacing: 12,
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(path == null ? 'No category yet' : categoryLeaf(path), style: context.text.bodyLarge),
                  if (path != null && path.contains(' > '))
                    Text(
                      path.substring(0, path.lastIndexOf(' > ')),
                      style: context.text.bodySmall?.copyWith(color: context.colors.onSurfaceVariant),
                    ),
                ],
              ),
            ),
            if (found == null)
              AsyncButton(
                label: 'Change',
                kind: ButtonKind.text,
                onPressed: _busy ? null : () => _search(widget.facts.title),
              ),
          ],
        ),
        if (found != null) ...[
          TextField(
            controller: _find,
            textInputAction: TextInputAction.search,
            decoration: InputDecoration(
              labelText: 'Find a category',
              hintText: 'What is it? Or an eBay category number',
              suffixIcon: IconButton(
                tooltip: 'Search',
                icon: const Icon(Icons.search),
                onPressed: _busy ? null : _search,
              ),
            ),
            onSubmitted: (_) => _search(),
          ),
          for (final c in found)
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(c.name),
              subtitle: c.path.isEmpty ? null : Text(c.path),
              onTap: _busy ? null : () => _pick(c),
            ),
        ],
      ],
    );
  }
}

/// One item specific: type, or pick from eBay's values.
class _AspectField extends StatefulWidget {
  const _AspectField(this.aspect, this.controller, {super.key});
  final EbayAspect aspect;
  final TextEditingController controller;

  @override
  State<_AspectField> createState() => _AspectFieldState();
}

class _AspectFieldState extends State<_AspectField> {
  final _focus = FocusNode();

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  /// With several values, the one being typed is the last.
  (String before, String typed) _split(String text) {
    final comma = widget.aspect.multiple ? text.lastIndexOf(',') : -1;
    return comma < 0 ? ('', text.trim()) : ('${text.substring(0, comma)}, ', text.substring(comma + 1).trim());
  }

  String? _check(String text) {
    final a = widget.aspect;
    if (a.values.contains(text)) return null;
    for (final v in a.multiple ? text.split(',').map((v) => v.trim()).where((v) => v.isNotEmpty) : [text]) {
      if (!a.freeText && !a.values.contains(v)) return '"$v" isn\'t one of eBay\'s choices. Pick one from the list.';
      if (v.length > a.maxLength) return 'Too long: ${v.length} of ${a.maxLength} characters';
    }
    return null;
  }

  @override
  Widget build(BuildContext context) => RawAutocomplete<String>(
    textEditingController: widget.controller,
    focusNode: _focus,
    optionsBuilder: (value) {
      final (_, typed) = _split(value.text);
      final lower = typed.toLowerCase();
      if (widget.aspect.values.contains(typed)) return widget.aspect.values.take(50);
      return widget.aspect.values.where((v) => v.toLowerCase().contains(lower)).take(50);
    },
    onSelected: (_) {},
    displayStringForOption: (option) => '${_split(widget.controller.text).$1}$option',
    fieldViewBuilder: (context, controller, focus, _) => Field(
      controller,
      widget.aspect.name,
      focusNode: focus,
      hint: widget.aspect.multiple ? 'Separate several with commas' : null,
      validator: _check,
    ),
    optionsViewBuilder: (context, select, options) => Align(
      alignment: Alignment.topLeft,
      child: Material(
        elevation: 4,
        borderRadius: BorderRadius.circular(8),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 240),
          child: ListView(
            padding: EdgeInsets.zero,
            shrinkWrap: true,
            children: [for (final o in options) ListTile(dense: true, title: Text(o), onTap: () => select(o))],
          ),
        ),
      ),
    ),
  );
}
