import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/data.dart';
import '../../core/errors.dart';
import '../../theme.dart';
import '../../widgets/buttons.dart';
import '../../widgets/dialogs.dart';
import '../../widgets/info_tip.dart';
import '../../widgets/states.dart';
import '../details.dart';

/// Category, condition and item specifics for one listing on eBay. Null when cancelled.
Future<ListingAnswers?> showEbayDetails(
  BuildContext context,
  String _,
  ItemFacts facts,
  PostingDetailsInput? details, {
  Future<void> Function(ListingAnswers answers)? onSave,
}) => showDialog<ListingAnswers>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _EbayDetailsDialog(facts, details, onSave),
);

class _EbayDetailsDialog extends ConsumerStatefulWidget {
  const _EbayDetailsDialog(this.facts, this.details, this.onSave);
  final ItemFacts facts;
  final PostingDetailsInput? details;
  final Future<void> Function(ListingAnswers answers)? onSave;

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
  bool _saving = false;
  String? _error;
  String? _aiError;

  /// The AI is working on it. Another number each time, so an answer nobody waits for any more is dropped.
  int? _asking;
  int _asked = 0;

  /// What the AI wrote, by aspect. A field that still holds it is marked.
  Map<String, String> _written = {};
  Set<String> _guesses = {};
  int? _estimate;
  bool _aiCategory = false;

  /// The AI has answered this form, now or before it was saved.
  late bool _filled = widget.details?.aiFilled ?? false;

  /// It was asked since the form opened, or since another category. Only people ask it again.
  bool _askedNow = false;

  static String _part(int n) => n == 0 ? '' : '$n';

  @override
  void initState() {
    super.initState();
    _start();
  }

  Future<bool> get _hasAi async {
    try {
      return (await ref.read(aiFeaturesProvider.future)).adapt;
    } catch (_) {
      return false;
    }
  }

  Future<void> _start() async {
    final ai = !_filled && await _hasAi;
    if (!mounted) return;
    // It may well choose another category, and with that all other questions. So nothing is shown before.
    if (ai && widget.details?.categoryId == null && !await _fill(widget.details)) return;
    if (mounted && _loaded == null) await _prepare(widget.details);
    if (ai && mounted) await _fillRequired();
  }

  Future<void> _fillRequired() async {
    if (_askedNow || _asking != null) return;
    final open = _loaded?.aspects.any((a) => a.required2 && _values(a).isEmpty) ?? false;
    if (open) await _fill(_current);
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

  PrepareEbayListingBody _body(PostingDetailsInput? details) {
    final f = widget.facts;
    return PrepareEbayListingBody(
      itemId: f.id,
      title: f.title,
      description: f.description,
      brand: (value: f.brand),
      size: (value: f.size),
      condition: (value: f.condition),
      category: (value: f.category),
      details: details,
    );
  }

  Future<void> _prepare(PostingDetailsInput? details) => _work(() async {
    final form = await ref.read(apiProvider).ebay.prepareEbayListing(body: _body(details));
    if (mounted) _show(form);
  });

  /// Lets the AI answer what is still empty. People can go on typing meanwhile.
  /// False: someone stopped it.
  Future<bool> _fill(PostingDetailsInput? details) async {
    final asking = ++_asked;
    setState(() {
      _asking = asking;
      _askedNow = true;
      _aiError = null;
    });
    try {
      final form = await ref.read(apiProvider).ebay.fillEbayListing(body: _body(details));
      if (!mounted || _asking != asking) return false;
      final now = _loaded;
      if (now == null) {
        _show(form);
      } else if (now.details.categoryId == form.details.categoryId) {
        _add(form);
      }
      _filled = true;
    } catch (e) {
      if (mounted && _asking == asking) _aiError = errorText(e);
    }
    if (!mounted || _asking != asking) return false;
    setState(() => _asking = null);
    return true;
  }

  /// Only into empty fields: someone may have typed in the others.
  void _add(EbayForm form) {
    for (final MapEntry(key: name, value: values) in {...?form.details.aspects}.entries) {
      final c = _aspects[name];
      if (c != null && c.text.trim().isEmpty) c.text = values.join(', ');
    }
    if (_ounces.text.trim().isEmpty && _pounds.text.trim().isEmpty) _setWeight(form.details.weightOz);
    _condition ??= form.details.conditionId;
    _mark(form);
  }

  void _setWeight(int? ounces) {
    _pounds.text = _part((ounces ?? 0) ~/ 16);
    _ounces.text = _part((ounces ?? 0) % 16);
  }

  void _mark(EbayForm form) {
    final suggested = {...?form.details.suggested};
    for (final name in suggested) {
      if (form.details.aspects?[name] case final values?) _written[name] = values.join(', ');
    }
    _guesses = {..._guesses, ...?form.details.check};
    _aiCategory = suggested.contains('category');
    if (suggested.contains('weight')) _estimate = form.details.weightOz;
  }

  bool _isAis(String name) => _written[name] != null && _aspects[name]?.text == _written[name];
  int get _weightOz => (int.tryParse(_pounds.text.trim()) ?? 0) * 16 + (int.tryParse(_ounces.text.trim()) ?? 0);

  void _show(EbayForm form) {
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
    _written = {};
    _guesses = {};
    if (_weightOz == 0) _setWeight(form.details.weightOz);
    _mark(form);
  }

  /// What is on the screen now, without the empty fields.
  PostingDetailsInput get _current => PostingDetailsInput(
    categoryId: _loaded?.details.categoryId,
    categoryName: _loaded?.details.categoryName,
    conditionId: _condition,
    aspects: _givenAnswers,
    weightOz: _weightOz == 0 ? null : _weightOz,
    suggested: _marks([if (_aiCategory) 'category', ..._written.keys.where(_isAis), if (_isEstimate) 'weight']),
    check: _marks(_guesses.where(_isAis)),
    alsoRequired: _loaded?.details.alsoRequired,
  );

  static List<String>? _marks(Iterable<String> names) => names.isEmpty ? null : names.toList();
  bool get _isEstimate => _estimate != null && _weightOz == _estimate;

  Map<String, List<String>> get _givenAnswers => {
    for (final MapEntry(:key, :value) in _answers.entries)
      if (value.isNotEmpty) key: value,
  };

  Future<void> _search([String? text]) => _work(() async {
    final found = await ref.read(apiProvider).ebay.findEbayCategories(q: text ?? _find.text.trim());
    if (mounted) _found = found;
  });

  Future<void> _pick(EbayCategory c) async {
    _asking = null;
    final now = _current;
    await _prepare(
      PostingDetailsInput(
        categoryId: c.id,
        categoryName: [if (c.path.isNotEmpty) c.path, c.name].join(' > '),
        conditionId: _condition,
        // Another category has other questions, but keep the answers they share.
        aspects: now.aspects,
        suggested: _marks([...?now.suggested?.where((name) => name != 'category')]),
        check: now.check,
      ),
    );
    _filled = false;
    _askedNow = false;
    if (await _hasAi && mounted) await _fillRequired();
  }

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

  bool get _mustComplete => widget.onSave != null;

  Future<void> _done() async {
    final form = _loaded!;
    final wrong = _form.currentState!.validateGranularly();
    if (wrong.isNotEmpty) return Scrollable.ensureVisible(wrong.first.context, alignment: 0.2);
    if (_mustComplete && form.details.categoryId == null) return setState(() => _error = 'Choose a category');
    final suggested = {...?form.details.aspects?.keys, ...?widget.details?.aspects?.keys, ..._written.keys};
    final weight = _weightOz;
    final answers = _answers;
    final given = (
      details: PostingDetailsInput(
        categoryId: form.details.categoryId,
        categoryName: form.details.categoryName,
        conditionId: _condition,
        aspects: {
          for (final MapEntry(:key, :value) in answers.entries)
            if (value.isNotEmpty || suggested.contains(key)) key: value,
        },
        weightOz: weight == 0 ? null : weight,
        aiFilled: _filled ? true : null,
        alsoRequired: form.details.alsoRequired,
      ),
      missing: [
        if (form.details.categoryId == null) 'a category',
        if (form.conditions.isNotEmpty && _condition == null) 'a condition',
        for (final a in form.aspects)
          if (a.required2 && answers[a.name]!.isEmpty) a.name,
      ],
    );
    if (widget.onSave case final save?) {
      setState(() => _saving = true);
      await _work(() => save(given));
      if (!mounted) return;
      setState(() => _saving = false);
      if (_error != null) return;
    }
    Navigator.pop<ListingAnswers>(context, given);
  }

  @override
  Widget build(BuildContext context) {
    final form = _loaded;
    final ai = ref.watch(aiFeaturesProvider).value?.adapt ?? false;
    final asked = form?.aspects.where((a) => a.required2).toList() ?? const [];
    final others = form?.aspects.where((a) => !a.required2).toList() ?? const [];
    final cancel = TextButton(onPressed: _saving ? null : () => Navigator.pop(context), child: const Text('Cancel'));
    final done = form == null
        ? null
        : FilledButton(onPressed: _busy ? null : _done, child: Text(_saving ? 'Working…' : 'Done'));
    final body = Form(
      key: _form,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 16,
        children: _children(form, ai: ai, asked: asked, others: others),
      ),
    );
    if (!context.isWide) {
      // The keyboard would leave little of a small dialog.
      return Dialog.fullscreen(
        child: Scaffold(
          appBar: AppBar(
            automaticallyImplyLeading: false,
            leading: IconButton(
              tooltip: 'Cancel',
              icon: const Icon(Icons.close),
              onPressed: _saving ? null : () => Navigator.pop(context),
            ),
            title: const Text('eBay details'),
            actions: [?done, const SizedBox(width: 16)],
          ),
          body: SafeArea(
            child: SingleChildScrollView(padding: const EdgeInsets.fromLTRB(16, 8, 16, 32), child: body),
          ),
        ),
      );
    }
    return AlertDialog(
      title: const Text('eBay details'),
      scrollable: true,
      content: SizedBox(width: 480, child: body),
      actions: [cancel, ?done],
    );
  }

  List<Widget> _children(
    EbayForm? form, {
    required bool ai,
    required List<EbayAspect> asked,
    required List<EbayAspect> others,
  }) => [
    Text(
      widget.facts.title,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
    ),
    if (_error ?? _aiError case final error?) ErrorNote(error),
    if (form == null)
      _asking != null
          ? _Asking(
              onStop: () {
                setState(() => _asking = null);
                _prepare(widget.details);
              },
            )
          : _busy || _error == null
          ? const LoadingState()
          : Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton(onPressed: () => _prepare(widget.details), child: const Text('Try again')),
            )
    else ...[
      if (_busy) const LinearProgressIndicator(semanticsLabel: 'Loading'),
      if (_asking != null)
        _AiNote(
          'Filling in the rest…',
          busy: true,
          action: TextButton(onPressed: () => setState(() => _asking = null), child: const Text('Stop')),
        )
      else if (_aiCategory || _written.isNotEmpty || _estimate != null)
        _AiNote(_guesses.isEmpty ? 'Filled in by AI.' : 'Filled in by AI. Please check.')
      else if (ai && form.details.categoryId != null)
        _askedNow && _aiError == null && _filled
            ? _AiNote(
                'The AI found nothing to add.',
                action: TextButton(onPressed: _busy ? null : () => _fill(_current), child: const Text('Try again')),
              )
            : Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  icon: const Icon(Icons.auto_awesome_outlined, size: 18),
                  label: Text(_aiError == null ? 'Fill in with AI' : 'Try AI again'),
                  onPressed: _busy ? null : () => _fill(_current),
                ),
              ),
      _category(form),
      if (form.conditions.isNotEmpty)
        DropdownButtonFormField<String>(
          key: ValueKey((form, 'condition')),
          initialValue: _condition,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Condition on eBay'),
          items: [for (final c in form.conditions) DropdownMenuItem(value: c.id, child: Text(c.name))],
          validator: (v) => _mustComplete && v == null ? 'Choose a condition' : null,
          onChanged: (v) => setState(() => _condition = v),
        ),
      for (final a in asked) _field(form, a),
      if (others.isNotEmpty)
        ExpansionTile(
          key: ValueKey((form, 'more')),
          title: const TipTitle('More details', 'Not required, but buyers filter their search by them.'),
          subtitle: ListenableBuilder(
            listenable: Listenable.merge([for (final a in others) _aspects[a.name]!]),
            builder: (context, _) => switch (others.where((a) => _values(a).isNotEmpty).length) {
              0 => const SizedBox.shrink(),
              final n => Text('$n filled in'),
            },
          ),
          tilePadding: EdgeInsets.zero,
          childrenPadding: const EdgeInsets.only(top: 8, bottom: 8),
          maintainState: true,
          children: [
            for (final a in others) Padding(padding: const EdgeInsets.only(bottom: 16), child: _field(form, a)),
          ],
        ),
      const TipTitle(
        'Packed weight',
        'The weight with its packaging. eBay needs it when your shipping policy charges by weight.',
      ),
      Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 16,
        children: [
          Expanded(child: _weight(_pounds, 'Pounds')),
          Expanded(child: _weight(_ounces, 'Ounces')),
        ],
      ),
      ListenableBuilder(
        listenable: Listenable.merge([_pounds, _ounces]),
        builder: (context, _) => _isEstimate ? const _AiNote('Estimated') : const SizedBox.shrink(),
      ),
    ],
  ];

  Widget _field(EbayForm form, EbayAspect a) => ListenableBuilder(
    key: ValueKey((form, a.name)),
    listenable: _aspects[a.name]!,
    builder: (context, _) => _AspectField(
      a,
      _aspects[a.name]!,
      required: _mustComplete && a.required2,
      ai: !_isAis(a.name)
          ? null
          : _guesses.contains(a.name)
          ? _Ai.guess
          : _Ai.found,
    ),
  );

  Widget _weight(TextEditingController c, String label) => Field(
    c,
    label,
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
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          path == null ? 'No category yet' : categoryLeaf(path),
                          style: context.text.bodyLarge,
                        ),
                      ),
                      if (_aiCategory) const _AiMark(),
                    ],
                  ),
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

/// How sure the AI is of an answer.
enum _Ai { found, guess }

class _Asking extends StatefulWidget {
  const _Asking({required this.onStop});
  final VoidCallback onStop;

  @override
  State<_Asking> createState() => _AskingState();
}

class _AskingState extends State<_Asking> {
  late final Timer _timer = Timer(const Duration(seconds: 15), () => setState(() => _long = true));
  bool _long = false;

  @override
  void initState() {
    super.initState();
    _timer;
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      const LoadingState(),
      Semantics(
        liveRegion: true,
        child: Text(
          _long ? 'Still working. This can take a minute.' : 'Reading the photos and text…',
          textAlign: TextAlign.center,
        ),
      ),
      const SizedBox(height: 8),
      TextButton(onPressed: widget.onStop, child: const Text('Fill in myself')),
    ],
  );
}

/// Next to what the AI filled in.
class _AiMark extends StatelessWidget {
  const _AiMark();

  @override
  Widget build(BuildContext context) => Tooltip(
    message: 'Filled in by AI',
    triggerMode: TooltipTriggerMode.tap,
    child: SizedBox.square(
      dimension: 44,
      child: Icon(Icons.auto_awesome_outlined, size: 18, color: context.colors.onSurfaceVariant),
    ),
  );
}

/// A line about what the AI did, with its sign.
class _AiNote extends StatelessWidget {
  const _AiNote(this.text, {this.busy = false, this.action});
  final String text;
  final bool busy;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Row(
      spacing: 8,
      children: [
        if (busy)
          const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2.5))
        else
          Icon(Icons.auto_awesome_outlined, size: 18, color: context.colors.onSurfaceVariant),
        Expanded(child: Text(text, style: context.text.bodyMedium)),
        ?action,
      ],
    ),
  );
}

/// One item specific: type, or pick from eBay's values.
class _AspectField extends StatefulWidget {
  const _AspectField(this.aspect, this.controller, {this.required = false, this.ai});
  final EbayAspect aspect;
  final TextEditingController controller;
  final bool required;

  /// Set while the field holds what the AI wrote.
  final _Ai? ai;

  @override
  State<_AspectField> createState() => _AspectFieldState();
}

class _AspectFieldState extends State<_AspectField> {
  final _focus = FocusNode();

  @override
  void initState() {
    super.initState();
    _focus.addListener(() => setState(() {}));
  }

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
      // Someone who only looks at a good answer shouldn't get another one by accident.
      if (typed.isNotEmpty && widget.aspect.values.contains(typed)) return const [];
      return widget.aspect.values.where((v) => v.toLowerCase().contains(lower)).take(50);
    },
    optionsViewOpenDirection: OptionsViewOpenDirection.mostSpace,
    onSelected: (_) {},
    displayStringForOption: (option) => '${_split(widget.controller.text).$1}$option',
    fieldViewBuilder: (context, controller, focus, _) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 4,
      children: [
        Field(
          controller,
          widget.aspect.name,
          focusNode: focus,
          hint: widget.aspect.multiple ? 'Separate several with commas' : null,
          required: widget.required,
          button: _focus.hasFocus && controller.text.isNotEmpty
              ? IconButton(tooltip: 'Clear', icon: const Icon(Icons.close, size: 18), onPressed: controller.clear)
              : widget.ai == null
              ? null
              : const _AiMark(),
          validator: _check,
        ),
        if (widget.ai == _Ai.guess)
          Padding(
            padding: const EdgeInsets.only(left: 12),
            child: Text(
              'Just a guess. Please check.',
              style: context.text.bodySmall?.copyWith(color: context.stickers.doubt),
            ),
          ),
      ],
    ),
    optionsViewBuilder: (context, select, options) => Align(
      alignment: Alignment.topLeft,
      child: Material(
        elevation: 4,
        borderRadius: BorderRadius.circular(8),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 200),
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
