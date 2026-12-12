# Process templates

One folder per template. The folder has the name of the template and holds `template.yaml`, with
the files the template refers to beside it, such as the role texts of agents.

The format is described by the schema in `packages/template-schema/template.schema.json`. Point
your editor's YAML support at it to get completion and error marks while you write.

A process admin checks a template with the action `check` and puts it in use for a project with
`activate`, both of the template service. A changed template is a new version: activate it again,
and it applies to runs that start from then on.
