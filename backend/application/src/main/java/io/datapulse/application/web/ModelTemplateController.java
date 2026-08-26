package io.datapulse.application.web;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import org.springframework.core.io.support.PathMatchingResourcePatternResolver;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * W7 reference-book templates shipped in the backend resources: codelist and
 * classifier (v2 models with matching disabled). The constructor loads a template
 * as its starting point instead of asking the user for JSON.
 */
@RestController
@RequestMapping("/api/v1/model-templates")
public class ModelTemplateController {

    private final ObjectMapper objectMapper = new ObjectMapper();
    private final PathMatchingResourcePatternResolver resourceResolver;

    public ModelTemplateController() {
        this.resourceResolver = new PathMatchingResourcePatternResolver();
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public List<TemplateResponse> templates() throws IOException {
        var resources = resourceResolver.getResources("classpath:templates/*.v2.json");
        var templates = new ArrayList<TemplateResponse>();
        for (var resource : resources) {
            try (var input = resource.getInputStream()) {
                var definition = objectMapper.readValue(input, new TypeReference<Map<String, Object>>() {
                });
                var fileName = resource.getFilename();
                var id = fileName == null ? "template" : fileName.replace(".v2.json", "");
                var label = id;
                if (definition.get("presentation") instanceof Map<?, ?> presentation) {
                    var domainLabelValue = presentation.get("domainLabel");
                    if (domainLabelValue != null) {
                        label = String.valueOf(domainLabelValue);
                    }
                }
                templates.add(new TemplateResponse(id, label, definition));
            }
        }
        templates.sort(Comparator.comparing(TemplateResponse::id));
        return templates;
    }

    public record TemplateResponse(String id, String label, Map<String, Object> definition) {
    }
}
